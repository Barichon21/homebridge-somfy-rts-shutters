import {
  Service,
  PlatformAccessory,
  CharacteristicValue,
  CharacteristicGetCallback,
  CharacteristicSetCallback,
} from 'homebridge';
import rfxcom from 'rfxcom';

import { CommandOutcome, SomfyRTSShuttersPlatform, ShutterConfig } from '../platform';

type RtsDirection = 'up' | 'down';

/**
 * How long to wait for the RFXtrx to confirm a frame before starting the run clock anyway.
 * The box sends frames one by one, so it can need several seconds when a few shutters are
 * commanded together: only give up after the rfxcom library itself has (12 s).
 */
const ACK_FALLBACK_MS = 13000;

/** How close to an end limit (in %) a run is never stopped, see reachableTarget(). */
const END_ZONE = 5;

/**
 * Where a move from this position really ends. Just before an end limit, the timed stop could
 * reach a motor already at rest there, which triggers its "my" favourite move: it runs to the
 * limit instead. Moving away from the limit, any target can be reached.
 */
const reachableTarget = (target: number, from: number): number => {
  if (target > from && target >= 100 - END_ZONE) {
    return 100;
  }
  return target < from && target <= END_ZONE ? 0 : target;
};

/** A run of the motor, started by a confirmed frame: its position is estimated from it. */
interface Run {
  target: number;
  /** Logical direction of the move: true = position increasing (opening). With `reversed` the
   *  RTS command sent may be the opposite one, so position estimation must never be derived
   *  from the command direction. */
  increasing: boolean;
  startPosition: number;
  startedAt: number;
  fullDurationSeconds: number;
  /** An intermediate position needs a stop from us; at 0 and 100 the motor stops by itself. */
  timedStop: boolean;
}

/** A move already shown in HomeKit, while its frame awaits the box's confirmation. */
interface PendingMove {
  command: RtsDirection;
  increasing: boolean;
  timedStop: boolean;
  /** The box refused the frame, which waits to be sent again: no motor has received it. */
  refused: boolean;
  /** The frame went out: the motor starts now. */
  begin: () => void;
  /** The frame never went out: the motor goes on with what it was doing. Returns false if a
   *  newer order already took over. */
  rollBack: () => boolean;
}

/** What becomes of a frame, as the box tells it. */
interface CommandHooks {
  onAck?: () => void;
  /** true: the box refused the frame, which waits to be sent again. false: it is sent again. */
  onRefused?: (refused: boolean) => void;
  /** Called before the frame is sent again. Returns false to give it up. */
  onRetry?: () => boolean;
  /** The frame is lost, or was refused and is out of date. */
  onFail?: () => void;
}

interface PersistedState {
  currentPosition: number;
  targetPosition: number;
  positionState: number;
}

/**
 * Somfy RTS motors have no position feedback: the RFXtrx can only fire and forget
 * "up" / "down" / "stop" commands. This accessory simulates an absolute position by
 * timing how long a move has been running for and comparing that to the calibrated
 * openDurationSeconds/closeDurationSeconds for the shutter, then stopping the motor
 * once the estimated position matches the target requested from HomeKit.
 *
 * The simulated position is saved into accessory.context so it survives a Homebridge
 * restart. It is only ever a best guess: if the motor is also driven by its original
 * RTS remote outside of Homebridge, the simulated position will drift from reality
 * until forceCloseAtStartup (or a manual full open/close) re-syncs it.
 */
export class ShutterAccessory {
  private readonly service: Service;
  private readonly rfy?: typeof rfxcom.Rfy;
  private readonly shutter: ShutterConfig;
  /** False when deviceId is malformed or the RFXtrx is unavailable: the accessory
   *  stays visible in HomeKit but commands become no-ops instead of crashing. */
  private readonly operational: boolean;

  private state: PersistedState;

  /** What the motor is doing, as far as confirmed frames tell. A newer order only replaces it
   *  once its own frame is confirmed: until then, or if it is refused, the run goes on. */
  private run?: Run;
  /** Fires at the end of the run. */
  private runTimer?: ReturnType<typeof setTimeout>;
  /** The newest order, while its frame is in flight (own frame, or the one of a group). */
  private pending?: PendingMove;
  /** Bumped by every newer order and every rollback: in-flight response hooks (ACK anchor,
   *  retry, rollback) check it so a superseded move can no longer mutate the state. */
  private moveGeneration = 0;
  /** True while the last command definitively failed to transmit (StatusFault). */
  private fault = false;
  /** This shutter's turn in a paced group dispatch, dropped by any newer order. */
  private dispatchTimer?: ReturnType<typeof setTimeout>;
  /** Safety net while waiting for an ACK: a mute box must not freeze the accessory. */
  private ackFallbackTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly platform: SomfyRTSShuttersPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    this.shutter = accessory.context.shutter as ShutterConfig;

    this.state = (accessory.context.state as PersistedState) ?? {
      currentPosition: 0,
      targetPosition: 0,
      positionState: this.platform.Characteristic.PositionState.STOPPED,
    };

    // Reconcile a state persisted in the middle of a move (Homebridge restarted while
    // a shutter was running): the timers are gone, but an RTS motor keeps running
    // until its end limit once commanded, so the best estimate is the extreme in the
    // direction of travel. Without this, HomeKit shows "Opening…" forever.
    const { INCREASING, DECREASING, STOPPED } = this.platform.Characteristic.PositionState;
    if (this.state.positionState !== STOPPED || this.state.targetPosition !== this.state.currentPosition) {
      const assumed =
        this.state.positionState === INCREASING ? 100 :
        this.state.positionState === DECREASING ? 0 :
        this.state.currentPosition;
      this.platform.log.warn(
        `[${this.shutter.name}] Restored a mid-move state (restart during a run): assuming the motor ` +
        `finished its travel at ${assumed}%.`,
      );
      this.state.currentPosition = assumed;
      this.state.targetPosition = assumed;
      this.state.positionState = STOPPED;
    }

    accessory.context.state = this.state;

    // Register even when not operational, so group membership stays resolvable.
    this.platform.registerShutterHandler(this.shutter.deviceId, this);

    // accessory.displayName is the configured name, already made HomeKit-valid and synced
    // by the platform. A cached accessory would otherwise keep, in its AccessoryInformation
    // Name, the name it was first registered with, even after a rename in the config.
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Name, this.accessory.displayName)
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Somfy')
      .setCharacteristic(this.platform.Characteristic.Model, 'RTS (via RFXCOM RFY)')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.shutter.deviceId);

    this.service =
      this.accessory.getService(this.platform.Service.WindowCovering) ||
      this.accessory.addService(this.platform.Service.WindowCovering);

    this.service.setCharacteristic(this.platform.Characteristic.Name, this.accessory.displayName);

    this.service
      .getCharacteristic(this.platform.Characteristic.CurrentPosition)
      .on('get', (callback: CharacteristicGetCallback) => callback(null, this.state.currentPosition));

    this.service
      .getCharacteristic(this.platform.Characteristic.PositionState)
      .on('get', (callback: CharacteristicGetCallback) => callback(null, this.state.positionState));

    this.service
      .getCharacteristic(this.platform.Characteristic.TargetPosition)
      .on('get', (callback: CharacteristicGetCallback) => callback(null, this.state.targetPosition))
      .on('set', this.setTargetPosition.bind(this));

    // Optional characteristic of WindowCovering: lets automations / the Eve app send
    // an explicit STOP mid-move (stock Home app does not expose a stop button).
    this.service
      .getCharacteristic(this.platform.Characteristic.HoldPosition)
      .on('set', (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
        if (value) {
          this.stopMovement();
        }
        callback();
      });

    // Optional StatusFault: raised when a command definitively failed to transmit
    // (after retries), cleared on the next confirmed transmission. 0=no fault, 1=fault.
    // StatusFault is not in the HAP definition of WindowCovering (Eve shows it, the Home
    // app ignores it): declare it as optional on this service first, otherwise HAP-NodeJS
    // logs "Characteristic not in required or optional characteristic section" each time
    // a new shutter accessory is created. Harmless on a cached accessory that has it already.
    this.service.addOptionalCharacteristic(this.platform.Characteristic.StatusFault);
    this.service
      .getCharacteristic(this.platform.Characteristic.StatusFault)
      .on('get', (callback: CharacteristicGetCallback) => callback(null, this.fault ? 1 : 0));

    const deviceIdOk = ShutterAccessory.isValidDeviceId(this.shutter.deviceId);
    if (!deviceIdOk) {
      this.platform.log.error(
        `[${this.shutter.name}] Invalid deviceId "${this.shutter.deviceId}" — expected 0xID/unitCode with ` +
        'ID between 0x00001 and 0xFFFFF and unitCode between 0 and 4 (RFY). Commands for this shutter are disabled.',
      );
    }
    this.operational = deviceIdOk && this.platform.rfxcom !== undefined;

    if (!this.operational) {
      this.syncCharacteristics();
      return;
    }

    this.rfy = new rfxcom.Rfy(this.platform.rfxcom, rfxcom.rfy.RFY);

    this.platform.rfxcom.on('ready', () => {
      if (this.shutter.forceCloseAtStartup) {
        this.platform.log.info(`[${this.shutter.name}] forceCloseAtStartup: closing`);
        // Real position is unknown (that is the point of the forced close): assume the
        // worst case, a full run from 100%, so the estimate stays coherent if interrupted.
        this.state.currentPosition = 100;
        this.startMove(0, this.members());
      }
    });

    this.syncCharacteristics();

    // Publish the initial (restored) state so the retained MQTT topic — and any tile
    // reading it — has a value from the first cycle, before any movement.
    this.publishState();
  }

  /**
   * Publish the settled state to MQTT (retained), if this shutter has an mqttId.
   * BAISSES (closed, 0%) / RELEVES (open, 100%) / PARTIEL (intermediate). Called on
   * every settle (STOPPED) and once at startup. Optimistic by nature: it reflects the
   * last commanded/simulated position, never a real physical readback (RTS is one-way).
   */
  private publishState() {
    const mqttId = this.shutter.mqttId;
    if (!mqttId) {
      return;
    }
    const pos = this.state.currentPosition;
    const etat = pos <= 5 ? 'BAISSES' : pos >= 95 ? 'RELEVES' : 'PARTIEL';
    this.platform.publishStoreState(mqttId, etat);
  }

  private setTargetPosition(value: CharacteristicValue, callback: CharacteristicSetCallback) {
    const target = Math.max(0, Math.min(100, +value));
    this.platform.log.debug(`[${this.shutter.name}] SET TargetPosition: ${target}`);

    if (!this.operational) {
      this.platform.log.warn(`[${this.shutter.name}] Ignoring TargetPosition ${target}: shutter is not operational (bad deviceId or RFXtrx unavailable).`);
      this.state.targetPosition = this.state.currentPosition;
      this.syncCharacteristics();
      return callback();
    }

    const isGroup = (this.shutter.members?.length ?? 0) > 0;
    const fullRun = target === 0 || target === 100;

    if (isGroup && !fullRun) {
      // Intermediate group target: one shared RF frame + one shared stop cannot land
      // members that start from different positions on the same percentage (motors all
      // run for the same time). Dispatch individually instead: each member emits its
      // own command and its own timed stop, so every one truly reaches the target.
      // The group accessory only simulates (no RF) and re-averages as members settle.
      // Dispatches are paced 250 ms apart so the box's transmit queue never piles up
      // (harmless for precision: each member's clock starts on its own ACK).
      this.prepareMove(target, false)?.begin();
      this.dispatchMove(this.members(), target);
    } else {
      // Full runs (and non-group shutters): end limits make a single frame exact for
      // every member regardless of starting position — keep the synchronized ballet.
      this.startMove(target, this.members());
    }

    callback();
  }

  /** Group support: commands these members one by one, paced 250 ms apart. */
  private dispatchMove(members: ShutterAccessory[], target: number) {
    members.forEach((member, index) => {
      clearTimeout(member.dispatchTimer);
      member.dispatchTimer = setTimeout(() => member.moveTo(target), index * 250);
    });
  }

  /**
   * Group support: individually dispatched move — the member emits its own RF command
   * and timed stop, so it genuinely reaches the requested position.
   */
  private moveTo(target: number) {
    if (!this.operational) {
      this.platform.log.warn(`[${this.shutter.name}] Ignoring group-dispatched move to ${target}%: shutter is not operational.`);
      return;
    }
    this.platform.log.debug(`[${this.shutter.name}] Group-dispatched move to ${target}%`);
    this.startMove(target);
  }

  /**
   * Group support: an idle group shows the average of its members once they are all at rest.
   * Checked when a member settles, and when the group's own run ends: a member may have been
   * refused its frame, or given another order, in the meantime.
   */
  refreshFromMembers(settledDeviceId: string) {
    const ids = this.shutter.members ?? [];
    if (this.isMoving || !(ids.includes(settledDeviceId) || settledDeviceId === this.shutter.deviceId)) {
      return;
    }
    const members = ids.flatMap((id) => this.platform.shutterHandler(id) ?? []);
    if (members.length === 0 || members.some((member) => member.isMoving)) {
      return;
    }
    const average = Math.round(members.reduce((sum, member) => sum + member.simulatedPosition, 0) / members.length);
    if (average !== this.state.currentPosition || average !== this.state.targetPosition) {
      this.settle(average);
    }
  }

  get simulatedPosition(): number {
    return this.state.currentPosition;
  }

  /** The shutters a group commands (none for an ordinary shutter). */
  private members(): ShutterAccessory[] {
    return (this.shutter.members ?? []).flatMap((id) => {
      const member = this.platform.shutterHandler(id);
      if (!member) {
        this.platform.log.warn(`[${this.shutter.name}] Unknown group member deviceId "${id}" — check the "members" list.`);
      }
      return member && member !== this ? member : [];
    });
  }

  /**
   * Shows a move in HomeKit without starting its run clock: the caller begins it once the
   * frame is confirmed, or rolls it back if the frame is lost. emitRf=false when the frame is
   * not this accessory's own (member following a group, group commanding its members one by
   * one). Returns nothing when there is no move to make.
   */
  private prepareMove(requested: number, emitRf: boolean): PendingMove | undefined {
    clearTimeout(this.dispatchTimer);
    this.dropRefusedMove();
    const position = this.estimateCurrentPosition();
    const target = reachableTarget(requested, position);

    // Being on target in the simulation proves nothing: the motor may have been moved with
    // its own remote, which RTS never reports. A full run (0 or 100) is therefore always
    // sent: it is absolute, and a no-op on a motor already at that end limit. There is no
    // such command for an intermediate position, where the simulation has to be trusted.
    const alwaysSend = emitRf && (target === 0 || target === 100);

    if (position === target && !this.isMoving && !alwaysSend) {
      // Nothing to send, so not a new move: the stop that ended the last one may still be
      // waiting to be re-sent, and must not be dropped as superseded.
      return undefined;
    }
    if (position === target && emitRf && !alwaysSend) {
      // The motor is physically running — or about to (frame in flight): it must be
      // countered with an explicit stop.
      this.sendCommand('stop', { onFail: this.freeze() });
      return undefined;
    }

    this.moveGeneration++;
    const generation = this.moveGeneration;
    const superseded = () => generation !== this.moveGeneration;
    this.clearAckFallback();

    // Logical travel (position increasing = opening) drives the duration and the
    // HomeKit PositionState; the RTS command only depends on it and on `reversed`.
    // 100 is always an opening, even when sent again from 100.
    const increasing = target === 100 || target > position;
    // Somfy RTS motors have their own end-of-travel limit switches, so when the
    // target is a full open/close we don't need to (and shouldn't) send an explicit
    // "stop": we just let the full run finish and mark the state as STOPPED for HomeKit.
    const timedStop = emitRf && target !== 0 && target !== 100;
    let startPosition: number | undefined;

    const move: PendingMove = {
      command: increasing !== !!this.shutter.reversed ? 'up' : 'down',
      increasing,
      timedStop,
      refused: false,
      begin: () => {
        if (superseded()) {
          if (!this.pending) {
            return; // stopped since
          }
          // The motor obeys this frame until the newer one, still in flight, reaches it.
        } else {
          if (startPosition !== undefined && !this.run) {
            return; // confirmed after the end of the run that the fallback had started
          }
          this.pending = undefined;
          this.clearAckFallback();
        }
        startPosition ??= this.estimateCurrentPosition();
        this.startRun({
          target,
          increasing,
          startPosition,
          startedAt: Date.now(),
          fullDurationSeconds: increasing ? this.shutter.openDurationSeconds : this.shutter.closeDurationSeconds,
          timedStop,
        });
      },
      rollBack: () => {
        if (superseded()) {
          return false;
        }
        this.moveGeneration++;
        if (startPosition !== undefined) {
          // The fallback had started this run, for a motor that never moved.
          this.settle(startPosition);
          return true;
        }
        this.pending = undefined;
        this.clearAckFallback();
        if (this.run && this.runTimer) {
          this.state.targetPosition = this.run.target;
          this.setPositionState(
            this.run.increasing
              ? this.platform.Characteristic.PositionState.INCREASING
              : this.platform.Characteristic.PositionState.DECREASING,
          );
          this.syncCharacteristics();
        } else {
          // At rest, unless the end of its run went by while the frame was being refused.
          this.finishRun(this.estimateCurrentPosition());
        }
        return true;
      },
    };

    this.pending = move;
    this.state.currentPosition = position;
    this.state.targetPosition = target;
    this.setPositionState(
      increasing
        ? this.platform.Characteristic.PositionState.INCREASING
        : this.platform.Characteristic.PositionState.DECREASING,
    );
    this.syncCharacteristics();
    return move;
  }

  /** Sends one movement frame, which moves this shutter and, for a group, all its members. */
  private startMove(target: number, members: ShutterAccessory[] = []) {
    const own = this.prepareMove(target, true);
    if (!own) {
      return;
    }
    // Members follow the fate of the group's frame: their clocks start with the group's once
    // it is confirmed, and they roll back with the group if it is lost.
    const followers = members.map((member) => {
      const move = member.prepareMove(target, false);
      // Even without a move to make, this order replaces the member's last one.
      return { member, move, order: move ? member.moveGeneration : ++member.moveGeneration };
    });
    const moves = [own, ...followers.flatMap(({ move }) => move ?? [])];

    const giveUp = () => {
      const [rolledBack] = moves.map((move) => move.rollBack());
      if (rolledBack) {
        this.platform.log.error(
          `[${this.shutter.name}] "${own.command}" could not be transmitted — rolling the simulated position back to ${this.state.currentPosition}%.`,
        );
      }
    };

    // Transmission-aware chronometry: the run timer only starts once the box confirms
    // the frame went out (ACK) — queue delays no longer eat into the timing. A frame
    // that definitively cannot be transmitted rolls the simulation back: the state
    // never pretends a motor moved when nothing was emitted.
    this.sendCommand(own.command, {
      onAck: () => moves.forEach((move) => move.begin()),
      onRefused: (refused) => moves.forEach((move) => {
        move.refused = refused;
      }),
      onRetry: () => {
        if (!this.isMoving && own.timedStop) {
          // The run started without a confirmation is over, and its stop was sent: this
          // frame would now start the motor again, with nobody to stop it.
          this.setFault(true);
          giveUp();
          return false;
        }
        const following = followers.filter(({ member, order }) => member.moveGeneration === order);
        if (following.length === followers.length) {
          return true;
        }
        // A member got a newer order in the meantime, which the group's frame would undo:
        // command the other ones individually instead.
        own.begin();
        this.dispatchMove(following.map(({ member }) => member), target);
        return false;
      },
      onFail: giveUp,
    });
    // Safety net: a mute box must not freeze HomeKit in "moving" forever.
    this.ackFallbackTimer = setTimeout(() => {
      if (this.pending !== own) {
        return;
      }
      this.platform.log.warn(`[${this.shutter.name}] No RFXtrx response after ${ACK_FALLBACK_MS / 1000} s — starting the run timer anyway.`);
      moves.forEach((move) => move.begin());
    }, ACK_FALLBACK_MS);
  }

  /** Starts the calibrated run clock. There is only ever one: it replaces any previous one. */
  private startRun(run: Run) {
    clearTimeout(this.runTimer);
    this.run = run;
    const deltaPercent = run.increasing ? run.target - run.startPosition : run.startPosition - run.target;
    this.runTimer = setTimeout(() => {
      this.runTimer = undefined;
      // With a newer order in flight, the motor runs on until its frame arrives.
      if (!this.pending) {
        this.finishRun(run.target);
      }
    }, Math.round((run.fullDurationSeconds * 1000 * Math.max(0, deltaPercent)) / 100));
  }

  /** Ends the run at this position, with a stop if the motor needs one there. */
  private finishRun(position: number) {
    const run = this.run;
    const end = run ? reachableTarget(position, run.startPosition) : position;
    this.settle(end);
    if (run?.timedStop && end !== 0 && end !== 100) {
      this.sendCommand('stop', { onFail: this.onStopLost(run.increasing) });
    }
  }

  /** The shutter is at rest at this position. */
  private settle(position: number) {
    clearTimeout(this.runTimer);
    this.runTimer = undefined;
    this.run = undefined;
    this.pending = undefined;
    this.clearAckFallback();
    this.state.currentPosition = position;
    this.state.targetPosition = position;
    this.setPositionState(this.platform.Characteristic.PositionState.STOPPED);
    this.syncCharacteristics(true);
  }

  /** Settles a moving shutter where its motor is believed to be, ahead of a stop frame that
   *  supersedes any order in progress. Returns what to do if that frame is lost. */
  private freeze(): () => void {
    const increasing = (this.pending ?? this.run)?.increasing ?? false;
    this.moveGeneration++;
    this.settle(this.estimateCurrentPosition());
    return this.onStopLost(increasing);
  }

  /**
   * If a stop definitively cannot be transmitted, the motor will run to its end of travel:
   * the state assumes that extreme instead of keeping a position the motor blew past.
   */
  private onStopLost(increasing: boolean): () => void {
    const generation = this.moveGeneration;
    return () => {
      if (generation !== this.moveGeneration) {
        return;
      }
      const extreme = increasing ? 100 : 0;
      this.platform.log.error(
        `[${this.shutter.name}] stop frame lost — the motor will run to its end of travel; assuming ${extreme}%.`,
      );
      this.settle(extreme);
    };
  }

  /** The motor never received a refused frame: a newer order has nothing to counter. */
  private dropRefusedMove() {
    if (this.pending?.refused) {
      this.pending.rollBack();
    }
  }

  private clearAckFallback() {
    if (this.ackFallbackTimer) {
      clearTimeout(this.ackFallbackTimer);
      this.ackFallbackTimer = undefined;
    }
  }

  get isMoving(): boolean {
    return this.run !== undefined || this.pending !== undefined;
  }

  private stopMovement() {
    const members = this.members();
    const shutters = [this, ...members];
    for (const shutter of shutters) {
      clearTimeout(shutter.dispatchTimer);
      shutter.dropRefusedMove();
    }
    // Freeze member simulations too — this also cancels their pending timed stops
    // (which would otherwise land on stopped motors and trigger "my" moves). Members may
    // be moving (individually dispatched) even when the group's own simulation is idle.
    const stops = shutters
      .filter((shutter) => shutter.isMoving)
      .map((shutter) => ({ shutter, onLost: shutter.freeze(), order: shutter.moveGeneration }));
    const memberStops = stops.filter(({ shutter }) => shutter !== this);
    const stopOneByOne = () => memberStops
      .filter(({ shutter, order }) => shutter.moveGeneration === order)
      .forEach(({ shutter, onLost }) => shutter.sendCommand('stop', { onFail: onLost }));

    if (memberStops.length < members.length) {
      // Never send a stop to a shutter at rest, as the group's frame would: a stray RTS
      // "stop" frame on an idle motor triggers its "my" favourite move.
      stopOneByOne();
    } else if (stops.length > 0) {
      this.sendCommand('stop', {
        onRetry: () => {
          if (memberStops.every(({ shutter, order }) => shutter.moveGeneration === order)) {
            return true;
          }
          // A member got a newer order in the meantime, which the group's stop would cut.
          stopOneByOne();
          return false;
        },
        onFail: () => stops.forEach(({ onLost }) => onLost()),
      });
    }
  }

  private estimateCurrentPosition(): number {
    if (!this.run || this.run.fullDurationSeconds <= 0) {
      return this.state.currentPosition;
    }
    const { startedAt, startPosition, increasing, fullDurationSeconds } = this.run;
    const elapsedSeconds = (Date.now() - startedAt) / 1000;
    const deltaPercent = (elapsedSeconds / fullDurationSeconds) * 100;
    const signedDelta = increasing ? deltaPercent : -deltaPercent;
    return Math.max(0, Math.min(100, Math.round(startPosition + signedDelta)));
  }

  /** deviceId format: 0xID/unitCode — ID 0x00001-0xFFFFF, unitCode 0-4 (RFY subtype). */
  private static isValidDeviceId(deviceId: string): boolean {
    const match = /^0x([0-9A-Fa-f]{1,5})\/([0-9]{1,2})$/.exec(deviceId ?? '');
    if (!match) {
      return false;
    }
    const id = parseInt(match[1], 16);
    const unitCode = parseInt(match[2], 10);
    return id >= 0x00001 && id <= 0xfffff && unitCode >= 0 && unitCode <= 4;
  }

  /**
   * Sends an RFY frame and follows its fate through the box's response:
   * - ack → onAck (and the fault flag clears)
   * - refusal, or missing confirmation on a movement command → automatic re-send
   *   (up to 2 times, 500 ms apart; re-sending up/down is harmless)
   * - missing confirmation on a *stop* → treated as sent, never re-sent (a duplicate
   *   stop reaching an idle motor triggers its "my" favourite move)
   * - refused, but superseded by a newer command meanwhile → dropped (onFail): re-sending it
   *   would undo that command
   * - definitive failure → StatusFault raised + onFail
   */
  private sendCommand(command: RtsDirection | 'stop', hooks: CommandHooks = {}, retriesLeft = 2) {
    const generation = this.moveGeneration;
    const superseded = () => generation !== this.moveGeneration;
    if (!this.operational || !this.rfy) {
      this.platform.log.warn(`[${this.shutter.name}] Ignoring "${command}": shutter is not operational (bad deviceId or RFXtrx unavailable).`);
      hooks.onFail?.();
      return;
    }
    this.platform.log.debug(`[${this.shutter.name}] RFY command: ${command} (${this.shutter.deviceId})`);
    let seqnbr: unknown;
    try {
      seqnbr = this.rfy.doCommand(this.shutter.deviceId, command);
    } catch (err) {
      this.platform.log.error(`[${this.shutter.name}] RFY command "${command}" failed:`, (err as Error)?.message ?? err);
      this.setFault(true);
      hooks.onFail?.();
      return;
    }
    if (typeof seqnbr !== 'number') {
      // No sequence tracking available: stay optimistic (pre-2.x lib behaviour).
      hooks.onAck?.();
      return;
    }
    this.platform.registerPendingCommand(seqnbr, this.shutter.name, command, (outcome: CommandOutcome) => {
      if (outcome === 'ack' || (outcome === 'ambiguous' && command === 'stop')) {
        if (outcome === 'ack') {
          this.setFault(false);
        }
        hooks.onAck?.();
        return;
      }
      if (superseded()) {
        hooks.onFail?.();
        return;
      }
      if (retriesLeft > 0) {
        this.platform.log.warn(`[${this.shutter.name}] Re-sending "${command}" in 500 ms (${retriesLeft} attempt(s) left).`);
        hooks.onRefused?.(outcome === 'failed');
        setTimeout(() => {
          if (superseded()) {
            hooks.onFail?.();
            return;
          }
          if (hooks.onRetry && !hooks.onRetry()) {
            return;
          }
          hooks.onRefused?.(false);
          this.sendCommand(command, hooks, retriesLeft - 1);
        }, 500);
        return;
      }
      this.setFault(true);
      hooks.onFail?.();
    });
  }

  private setFault(faulted: boolean) {
    if (this.fault === faulted) {
      return;
    }
    this.fault = faulted;
    this.service.updateCharacteristic(this.platform.Characteristic.StatusFault, faulted ? 1 : 0);
  }

  private setPositionState(state: number) {
    this.state.positionState = state;
  }

  private syncCharacteristics(persist = false) {
    this.service.updateCharacteristic(this.platform.Characteristic.PositionState, this.state.positionState);
    this.service.updateCharacteristic(this.platform.Characteristic.TargetPosition, this.state.targetPosition);
    this.service.updateCharacteristic(this.platform.Characteristic.CurrentPosition, this.state.currentPosition);

    if (persist) {
      this.accessory.context.state = this.state;
      this.platform.api.updatePlatformAccessories([this.accessory]);
      // Settled state: let group accessories re-average their members.
      this.platform.notifyShutterSettled(this.shutter.deviceId);
      // Settled = final position for this move: mirror it to MQTT for dashboards.
      this.publishState();
    }
  }
}
