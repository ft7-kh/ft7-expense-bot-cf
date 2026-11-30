// worker/noop.js — replaces dotenv and the Node health-check http server inside the Worker.
module.exports = {
  config() {},
  createServer() { return { listen() { return this; } }; },
};
