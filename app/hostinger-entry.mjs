import { createConnectServer } from './connect-server/server.mjs';
process.umask(0o077);
const { server } = await createConnectServer({ directory: process.env.CONNECT_DATA_DIR, env: process.env });
server.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
