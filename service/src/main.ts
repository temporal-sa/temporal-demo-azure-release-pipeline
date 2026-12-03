import { createApp } from './app';
import { loadConfig } from './config';

const config = loadConfig();
createApp(config).listen(config.port, () => {
  console.log(`demo-service listening on :${config.port} (env=${config.appEnv}, commit=${config.commitSha})`);
});
