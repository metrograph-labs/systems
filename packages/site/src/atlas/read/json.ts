/** These readers divide the text of a terminal into values. A person can paste the output of many commands in one field. */

/**
 * This function gives each JSON value of a text with zero or more values, one after the other. `ethtool --json` makes one
 * value for each call. A text that is not JSON throws a `SyntaxError`.
 */
export const jsonValues = (text: string): unknown[] => {
  const values: unknown[] = [];
  let [depth, start, quoted] = [0, -1, false];
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quoted) {
      if (char === "\\") at++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "[" || char === "{") {
      if (depth++ === 0) start = at;
    } else if (char === "]" || char === "}") {
      if (--depth === 0) values.push(JSON.parse(text.slice(start, at + 1)));
      if (depth < 0) throw new SyntaxError(`the text has a ${char} with no start`);
    } else if (depth === 0 && char.trim() !== "") throw new SyntaxError(`the text is not JSON: ${text.slice(at, at + 30).split("\n")[0]!}`);
  }
  if (depth !== 0) throw new SyntaxError("the JSON has no end. Is a part of the output missing?");
  return values;
};

/** This function gives the items of each value. A value that is not a list is one item. */
export const jsonItems = (text: string): unknown[] => jsonValues(text).flatMap((value): unknown[] => (Array.isArray(value) ? value : [value]));
