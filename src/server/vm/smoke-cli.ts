import { loadLocalEnv } from '../env';
import { openDatabase } from '../persistence/database';
import { Store } from '../persistence/store';
import { loadVmConfig } from './config';
import { createVmService } from './service';

loadLocalEnv();

const config = loadVmConfig();
if (!config) {
  console.error('SPEC_LATHE_TART_VM_NAME is not configured.');
  process.exitCode = 1;
} else {
  const cycle = process.argv.includes('--cycle');
  const dbPath = process.env.SPEC_LATHE_DB_PATH ?? 'data/spec-lathe.db';
  const db = openDatabase(dbPath);
  const store = new Store(db);
  const service = createVmService(config, store);

  try {
    const reconciled = await service.reconcile();
    console.log('reconcile', JSON.stringify(reconciled));

    if (cycle) {
      const started = await service.start();
      console.log('start', JSON.stringify(started));
      const stopped = await service.stop();
      console.log('stop', JSON.stringify(stopped));
    }
  } finally {
    db.close();
  }
}
