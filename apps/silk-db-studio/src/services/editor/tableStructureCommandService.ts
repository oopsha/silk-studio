export type TableStructureCommands = {
  /** Same as the object editor header's Save button; does nothing when it is disabled. */
  save: () => Promise<void>;
};

const commandsByTabId = new Map<string, TableStructureCommands>();

export function registerTableStructureCommands(
  tabId: string,
  commands: TableStructureCommands,
): () => void {
  commandsByTabId.set(tabId, commands);
  return () => {
    if (commandsByTabId.get(tabId) === commands) {
      commandsByTabId.delete(tabId);
    }
  };
}

export function getTableStructureCommands(tabId: string): TableStructureCommands | undefined {
  return commandsByTabId.get(tabId);
}
