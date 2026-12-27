'use strict';

const path = require('path');
const { MuseStore } = require('./store');
const { MuseEngine } = require('./engine');
const { createMuseRoutes } = require('./routes');
const { registerMuseMcpTools } = require('./mcp-tools');

let singleton = null;

function createMuseStudio({ dataDir } = {}) {
  if (singleton) return singleton;
  const resolvedDataDir = dataDir || path.join(__dirname, 'data');
  const store = new MuseStore(resolvedDataDir);
  const engine = new MuseEngine(store);
  const handleRequest = createMuseRoutes({ store, engine });

  singleton = {
    id: 'muse-studio',
    store,
    engine,
    handleRequest,
    registerMcpTools: (mcpServer, z) => registerMuseMcpTools(mcpServer, { store, engine, z }),
    shutdown: () => engine.shutdown(),
  };
  return singleton;
}

module.exports = { createMuseStudio };
