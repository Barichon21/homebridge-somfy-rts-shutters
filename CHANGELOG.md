# Changelog

## 0.5.7 (2026-12-29)

La 0.5.6 n'a pas été publiée sur npm : cette version apporte aussi ses corrections.

- **Une trame de groupe refusée ne fait plus croire que les volets ont bougé.** Sur « tout
  fermer » ou « tout ouvrir », chaque membre lançait son chrono dès la demande. Si le
  RFXtrx refusait la trame trois fois, seul le groupe revenait en arrière : les membres
  affichaient leur nouvelle position, puis le groupe aussi. Le chrono des membres démarre
  maintenant avec celui du groupe, à la confirmation de la trame, et ils reviennent en
  arrière avec lui si elle est perdue. Même règle pour `forceCloseAtStartup`, qui
  affichait « fermé » même après un refus et ignorait les membres d'un groupe.
- **Un ordre refusé ne change plus rien au mouvement en cours.** Un volet en route vers
  50 % perdait son `stop` dès qu'un nouvel ordre arrivait, même refusé ensuite : il filait
  jusqu'à la butée. Il s'arrête désormais à 50 %, et Maison l'affiche.
- **Un groupe n'écrase plus l'ordre donné entre-temps à un seul volet**, que sa trame soit
  ré-émise après un refus ou que ses membres soient commandés un par un (scène « groupe à
  50 %, un volet à 0 % »).
- **Plus de `stop` vers un volet à l'arrêt, qui l'envoie sur sa position favorite « my »**,
  quand HoldPosition suit de près un ordre refusé, ou vise un groupe dont seuls certains
  membres bougent.
- **À 5 % ou moins d'une butée, un volet va jusqu'à la butée** (fermer à 3 %, ouvrir à
  97 %), et Maison affiche 0 ou 100 %. Le `stop` pouvait partir après la butée et envoyer
  le volet sur sa position favorite « my ».
- **Durées à renseigner sans marge.** Si les tiennes comprennent la marge de 1 à 2 s que le
  README conseillait, retire-la : elle fait dépasser toutes les positions intermédiaires,
  et un `stop` peut encore partir trop tard entre 6 et 11 % ou entre 89 et 94 %.
- Un groupe affiche toujours la moyenne de ses membres une fois qu'ils sont tous à l'arrêt.

## 0.5.6 (2026-12-29)

- **Plus de `stop` en double quand le RFXtrx confirme tard.** Il émet les trames une par
  une et peut mettre plusieurs secondes à confirmer la dernière quand plusieurs volets
  partent ensemble. Au-delà de 4 s (« No RFXtrx response after 4 s » dans les logs), le
  chrono démarrait sans attendre, puis une seconde fois à la confirmation : le second
  `stop` pouvait envoyer un volet déjà arrêté sur sa position favorite « my », ou couper
  l'ordre suivant. Un mouvement n'a plus qu'un seul chrono, et le filet anti-gel attend
  13 s, soit plus que le délai de la bibliothèque `rfxcom` (12 s).
- **Une trame refusée n'est plus ré-émise si un ordre plus récent est arrivé entre-temps** :
  un `up` ré-émis rouvrait un volet que l'on venait de refermer (Maison l'affichait fermé),
  un `stop` ré-émis coupait le mouvement suivant.
- Après l'échec définitif d'une trame, le chrono éventuellement déjà lancé est annulé : son
  `stop` partait vers un moteur resté immobile.

## 0.5.5 (2026-12-29)

- **0 % et 100 % sont toujours émis**, même quand le plugin pense que le volet y est
  déjà. Le RTS ne signale jamais une manœuvre faite à la télécommande murale : ensuite,
  Maison affichait encore « fermé » et « tout fermer » n'envoyait aucune trame. Vaut pour
  un volet seul comme pour un groupe (toujours une seule trame de groupe) ; la trame est
  sans effet sur un moteur déjà en butée. Le même raccourci ignorait aussi « tout fermer »
  pendant qu'un volet du groupe s'ouvrait, ou après un refus de la trame de groupe par le
  RFXtrx : le volet restait ouvert et Maison l'affichait fermé.
- Ouvrir puis refermer aussitôt un volet fermé envoie `down`, au lieu d'un `stop` qui le
  laissait entrouvert.
- Un groupe n'est plus recalé sur la moyenne de ses membres pendant qu'il attend l'accusé
  d'émission de sa propre trame : sa cible était écrasée, et il pouvait rester affiché
  « Ouverture… ».
- Inchangé : une position intermédiaire (1-99 %) n'est pas ré-émise si le plugin pense que
  le volet y est déjà (aucun ordre RTS ne vise une position intermédiaire absolue).

## 0.5.4 (2026-12-20)

- **Plus d'avertissement HAP-NodeJS sur `Status Fault`** à la création d'un volet :
  `[<volet>@@Status Fault] Characteristic not in required or optional characteristic
  section for service WindowCovering. Adding anyway.` `StatusFault` ne fait pas partie de
  la définition HAP de WindowCovering ; elle est désormais déclarée comme optionnelle sur
  le service avant d'être ajoutée. Comportement inchangé : l'indicateur de panne
  d'émission reste visible dans Eve (ignoré par l'app Maison), et les volets déjà en
  cache, qui l'ont déjà, ne sont pas modifiés.

## 0.5.3 (2026-12-20)

- **Renommer un volet dans la config renomme enfin l'accessoire en cache.** L'UUID
  dérive du `deviceId` : l'accessoire en cache était réutilisé avec le nom de sa
  première inscription (nom d'accessoire et caractéristique `Name` de
  l'AccessoryInformation), seul le service WindowCovering suivait la config. Un ancien
  nom invalide comme « Stores (all) » continuait donc de déclencher
  `HAP-NodeJS WARNING … invalid 'Name'` à chaque démarrage, même corrigé dans la config.
  Au redémarrage, le nom en cache est mis à jour (log « Renaming cached accessory ») ;
  l'avertissement apparaît une dernière fois au chargement de l'ancien cache, puis plus
  du tout.
- **Noms conformes HomeKit** : un nom qui ne commence ou ne finit pas par une lettre ou
  un chiffre, ou qui contient un emoji ou un symbole non supporté, est ajusté avec un
  avertissement (« Stores (all) » → « Stores all ») au lieu d'être exposé tel quel
  (règle de HAP-NodeJS 2.3 / Homebridge 2.5).
- Homebridge 1.8 (sans `updateDisplayName()`) reste supporté.

## 0.5.2 (2026-12-20)

- **Compatibilité Node.js 26** déclarée (`engines.node` : `^20 || ^22 || ^24 || ^26`).
  Aucun changement de code : vérifié sous Node 26.15.1 par installation fraîche du
  paquet — le binding série natif (`@serialport/bindings-cpp`, build **N-API**, donc ABI
  stable entre versions de Node) se charge et s'exécute sans recompilation, le plugin
  s'enregistre et s'instancie sans erreur. Supprime l'avertissement `EBADENGINE` à
  l'installation sous Node 26 (et l'échec d'installation avec `engine-strict=true`).

## 0.5.1 (2026-07-27)

- Ajout du keyword `supports-hap` dans `package.json` (transport HAP déclaré, requis par
  la vérification Homebridge).

## 0.5.0 (2026-07-16) — publication MQTT des états

- **Publication MQTT (optionnelle)** : chaque volet muni d'un `mqttId` publie son état
  stabilisé (retained) sur `<topicPrefix>/<mqttId>/etat` — `BAISSES` (0 %), `RELEVES`
  (100 %) ou `PARTIEL` (intermédiaire) — à chaque immobilisation et au démarrage, pour
  alimenter tableaux de bord et automatisations. Bloc `mqtt` au niveau plateforme
  (`broker`, `username`, `password`, `topicPrefix` par défaut `home/stores`). Sans bloc
  `mqtt` ni `mqttId`, rien n'est publié ; une panne du broker n'affecte jamais le
  pilotage (connexion non bloquante, reconnexion automatique).

## 0.4.0 (2026-07-15) — « transmission-aware »

- **Chronométrage ancré sur l'ACK** : le chrono d'un mouvement démarre quand le RFXtrx
  confirme l'émission de la trame, plus au moment de l'envoi — les retards de file
  d'attente du boîtier ne faussent plus les positions.
- **Ré-émission automatique** : une trame refusée (NAK, « Unknown RFY remote ID ») ou
  non confirmée est ré-émise jusqu'à 2 fois (500 ms d'intervalle). Exception de
  sécurité : un `stop` sans confirmation n'est **jamais** ré-émis (un doublon atteignant
  un moteur déjà arrêté déclencherait sa position favorite « my »).
- **Rollback de simulation** : après échec définitif, la position simulée revient à sa
  valeur d'avant la commande — l'état ne prétend plus qu'un moteur a bougé quand rien
  n'a été émis — et la caractéristique **`StatusFault`** est levée (visible dans Eve),
  effacée à la prochaine émission confirmée.
- **Stop perdu = butée assumée** : si un `stop` chronométré ne peut définitivement pas
  être émis, le moteur finira sa course ; l'état reflète l'extrémité du trajet au lieu
  de conserver une position dépassée.
- **Filet anti-gel** : boîtier muet → le chrono démarre quand même après 4 s (avertissement).
- **Dispatch de groupe cadencé** : les commandes individuelles d'un groupe partent
  espacées de 250 ms pour ne jamais engorger la file d'émission du boîtier (sans effet
  sur la précision : chaque store est chronométré sur son propre ACK).

## 0.3.2 (2026-07-15)

- `config.schema.json` conforme au standard JSON Schema : les `"required": true` par
  champ (ancien style Homebridge) sont remplacés par des tableaux `required` au niveau
  objet — signalé par le bot de vérification Homebridge.

## 0.3.1 (2026-07-14)

- Observabilité : les réponses du RFXtrx à chaque commande sont désormais corrélées au
  volet émetteur et loguées — ACK en debug, absence de confirmation en warning nuancé,
  refus (« Unknown RFY remote ID », NAK…) en warning explicite « le moteur n'a pas reçu
  cet ordre ». Les pannes silencieuses (volet désappairé, trame perdue) deviennent
  visibles d'un coup d'œil dans les logs Homebridge.

## 0.3.0 (2026-07-13)

- **Groupes : dispatch hybride.** Cible intermédiaire (1-99 %) → chaque membre est
  commandé individuellement (sa trame, son stop, ses durées) et atteint réellement le
  pourcentage demandé quel que soit son point de départ. Cible 0/100 % → trame de groupe
  unique conservée (départ synchrone, exactitude par les butées moteur).
- HoldPosition d'un groupe : stop radio unique + gel des simulations membres, avec
  annulation de leurs stops programmés (aucune trame « stop » sur moteur à l'arrêt, qui
  déclencherait la position « my »).

## 0.2.0 (2026-07-13)

- Accessoires de groupe (`members` dans la config) : les membres suivent les mouvements
  du groupe en simulation, le groupe affiche la moyenne de ses membres.
- Réconciliation au démarrage d'un état persisté en plein mouvement (un moteur RTS finit
  sa course : l'état est ramené à l'extrémité du trajet au lieu de rester « Ouverture… »).

## 0.1.1 (2026-07-06)

- Durcissement : plus aucun crash du (child) bridge sur `tty` manquant, erreur du port
  série ou `deviceId` invalide (unitCode RFY 0-4) — accessoires inertes avec log explicite.

## 0.1.0 (2026-07-06)

- Version initiale : WindowCovering natif avec position simulée par chronométrage
  calibré, persistance, gestion des interruptions, HoldPosition, scripts d'appairage
  et de calibration sans RFXmngr.
