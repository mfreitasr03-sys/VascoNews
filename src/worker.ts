// worker.ts — ingestão agendada a cada INGEST_INTERVAL_MINUTES (padrão 10).
// Usa node-cron dentro do processo: não depende de cron do SO.
// Roda uma ingestão imediata na inicialização e depois no intervalo.

import 'dotenv/config';
import cron from 'node-cron';
import { loadConfig } from './config.js';
import { runIngest } from './ingest/run.js';
import { closePool } from './db.js';

const config = loadConfig();
const interval = config.ingestIntervalMinutes;

let running = false;

async function tick(): Promise<void> {
  if (running) {
    console.log(JSON.stringify({ level: 'warn', msg: 'ingest_skip_overlap' }));
    return;
  }
  running = true;
  try {
    await runIngest({ dryRun: false });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'worker_tick_error', err: String(err) }));
  } finally {
    running = false;
  }
}

console.log(
  JSON.stringify({ level: 'info', msg: 'worker_start', intervalMinutes: interval }),
);

void tick();
cron.schedule(`*/${interval} * * * *`, () => void tick());

function shutdown(signal: string): void {
  console.log(JSON.stringify({ level: 'info', msg: 'worker_shutdown', signal }));
  void closePool().finally(() => process.exit(0));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
