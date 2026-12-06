import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { createGateway } from './gateway.js';
import { gatewayServer } from './local/http.js';
import { MAX_BUNDLE_BYTES, MAX_REGISTRY_BYTES, readJsonFile } from './local/json-file.js';
import { verifyHistoricalEvidence } from './release/verify.js';

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      database: { type: 'string' },
      port: { type: 'string', default: '8080' },
      help: { type: 'boolean' },
      verify: { type: 'string' },
    },
  });
  const usage = [
    'node src/main.js --config <registry.json> --database <ledger.sqlite> [--port 8080]',
    'node src/main.js --config <registry.json> --verify <audit-bundle.json>',
  ].join('\n');
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.verify) {
    if (!values.config || values.database) throw new Error(usage);
    const config = await readJsonFile(values.config, MAX_REGISTRY_BYTES);
    const bundle = await readJsonFile(values.verify, MAX_BUNDLE_BYTES);
    console.log(JSON.stringify(verifyHistoricalEvidence(config, bundle)));
    return;
  }
  if (!values.config || !values.database || !/^(0|[1-9][0-9]{0,4})$/.test(values.port) ||
      Number(values.port) > 65535) {
    throw new Error(usage);
  }
  if (resolve(values.config) === resolve(values.database)) {
    throw new Error('registry and ledger must be different files');
  }
  const config = await readJsonFile(values.config, MAX_REGISTRY_BYTES);
  const gateway = createGateway({ config, database: values.database });
  const server = gatewayServer(gateway);
  server.once('close', () => gateway.close());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(values.port), '127.0.0.1', resolve);
    });
  } catch (error) {
    gateway.close();
    throw error;
  }
  console.log(JSON.stringify({ address: '127.0.0.1', port: server.address().port }));
  const stop = () => {
    if (server.listening) server.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
