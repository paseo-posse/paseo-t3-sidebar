import * as React from "react";
import { useActionHandler, useActionScope, type PluginClientContext } from "@getpaseo/plugin/client";
import { attachModifierHold, isDesktopApp, terminalTakesCtrlKeys } from "./web";

const scopeName = "sidebar";
// Paseo does not tell a plugin which digit was pressed, so each row number has its own action.
const rowNumbers = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
const actionOf = (number: number) => "row.open-" + number;

// Paseo binds the same keys to its own list. It tries the keys of an active scope first, so these win while the
// sidebar is mounted. They also win over a key that the user set for another Paseo action.
export function addRowShortcuts(client: PluginClientContext) {
  const cleanups = rowNumbers.flatMap(number => [
    client.addAction({ id: actionOf(number), title: "Open sidebar row " + number, context: "global" }),
    client.addKeybinding({ action: actionOf(number), combo: "Mod+" + number, when: { scope: scopeName } }),
  ]);
  return () => cleanups.forEach(cleanup => void cleanup());
}

// Opens the row at the pressed number. Returns true while the rows show their numbers. Only the desktop app uses
// these keys, because browsers use them to change tabs.
export function useRowShortcuts(openRow: (index: number) => void): boolean {
  const desktop = isDesktopApp();
  const scope = useActionScope(scopeName, { active: desktop });
  for (const number of rowNumbers) {
    // A number without a row still takes the key. Otherwise Paseo opens a row of its own hidden list.
    useActionHandler(actionOf(number), () => {
      if (terminalTakesCtrlKeys()) return { handled: false };
      openRow(number - 1);
    }, { scope });
  }
  const [held, setHeld] = React.useState(false);
  React.useEffect(() => desktop ? attachModifierHold(setHeld) : undefined, [desktop]);
  return held;
}
