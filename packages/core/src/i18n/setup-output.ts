/**
 * Setup-page texts for servers that print the setup code to their own output (the Node server).
 * Kept out of the main catalogs, which the browser bundles carry as well, so adding them leaves the
 * static files of a Cloudflare deployment unchanged.
 */
export interface SetupOutputTexts {
  findOutput: string;
  findSqlite: string;
}

export const setupOutputTexts: Record<string, SetupOutputTexts> = {
  en: {
    findOutput:
      'In this server’s output (with Docker: docker logs and the container name). The code is written there when the server starts and each time this page opens; reload this page if you don’t see it yet.',
    findSqlite: 'Or read it from the database file with the sqlite3 tool:',
  },
  nl: {
    findOutput:
      'In de uitvoer van deze server (met Docker: docker logs en de naam van de container). De code wordt daar gezet als de server start en elke keer als deze pagina opent; laad deze pagina opnieuw als je hem nog niet ziet.',
    findSqlite: 'Of lees hem uit het databasebestand met het programma sqlite3:',
  },
};
