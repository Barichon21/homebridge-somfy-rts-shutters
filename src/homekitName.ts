/**
 * HomeKit naming rules, as enforced by HAP-NodeJS 2.3 (Homebridge 2.5) in
 * util/checkName: a name must start and end with a letter or a digit; in between,
 * only letters, digits, spaces, apostrophes and the punctuation & ! . _ : ; ( ) / , -
 * are accepted. Any other name logs a "HAP-NodeJS WARNING … invalid 'Name'" at every
 * startup, and the Home app may refuse the accessory or leave it unresponsive.
 */
const VALID_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u;
const UNSUPPORTED_CHARS = /[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]/gu;
const LEADING_OR_TRAILING_NON_ALNUM = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/**
 * Returns `name` unchanged when HomeKit accepts it, otherwise the closest valid name:
 * emojis and unsupported symbols become spaces, leading/trailing punctuation is
 * dropped together with any parenthesis it leaves unpaired ("Stores (all)" →
 * "Stores all"), and runs of spaces are collapsed. Returns '' if nothing is left.
 */
export function toHomeKitName(name: string): string {
  if (VALID_NAME.test(name)) {
    return name;
  }
  const trimmed = name.replace(UNSUPPORTED_CHARS, ' ').replace(LEADING_OR_TRAILING_NON_ALNUM, '');
  return removeUnpairedParentheses(trimmed)
    .replace(/\p{Zs}+/gu, ' ')
    .replace(LEADING_OR_TRAILING_NON_ALNUM, '');
}

function removeUnpairedParentheses(text: string): string {
  const chars = [...text];
  const openIndexes: number[] = [];
  chars.forEach((char, i) => {
    if (char === '(') {
      openIndexes.push(i);
    } else if (char === ')' && openIndexes.pop() === undefined) {
      chars[i] = ' ';
    }
  });
  for (const i of openIndexes) {
    chars[i] = ' ';
  }
  return chars.join('');
}
