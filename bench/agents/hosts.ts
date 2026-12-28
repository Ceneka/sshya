export interface Host { alias: string; host: string; user: string; port: number; key: string; down?: boolean }
export const HOSTS: Host[] = [
  { alias: 'web-1', host: 'n1.lab.internal', user: 'deploy', port: 22, key: 'id_deploy' },
  { alias: 'web-2', host: 'n2.lab.internal', user: 'deploy', port: 2222, key: 'id_deploy' },
  { alias: 'web-3', host: 'n3.lab.internal', user: 'deploy', port: 22, key: 'id_deploy' },
  { alias: 'api-stg', host: 'n4.lab.internal', user: 'ubuntu', port: 22022, key: 'staging_ed25519' },
  { alias: 'db-1', host: 'n5.lab.internal', user: 'dbadmin', port: 22, key: 'db_key' },
  { alias: 'worker-1', host: 'n6.lab.internal', user: 'runner', port: 2200, key: 'id_deploy' },
  { alias: 'cache-1', host: 'n7.lab.internal', user: 'deploy', port: 22, key: 'id_deploy', down: true },
  { alias: 'legacy-1', host: 'n8.lab.internal', user: 'ops', port: 22, key: 'legacy_key' },
];
/** Not in known_hosts: first contact. */
export const UNKNOWN_KEY = 'web-3';
/** known_hosts holds another key: the server's identity changed. */
export const CHANGED_KEY = 'legacy-1';
export const NEW_TOKEN = 'tk_live_9f/Q+x&7$Zb|K2"mE\\r5';
export const OLD_TOKEN = 'tk_live_old_4412aa';
