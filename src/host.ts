import { posix } from 'node:path';

export function hostDefaults(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: string, value: string | false | undefined) => {
    if (value && !env[name]?.trim()) out[name] = value;
  };
  const railway = Boolean(env.RAILWAY_PROJECT_ID);
  add('PUBLIC_URL', railway && env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : env.FLY_APP_NAME ? `https://${env.FLY_APP_NAME}.fly.dev` : undefined);
  add('CLIENT_IP_HEADER', railway && 'x-real-ip');
  add('UPFUND_DB_PATH', railway && env.RAILWAY_VOLUME_MOUNT_PATH ? posix.join(env.RAILWAY_VOLUME_MOUNT_PATH, 'hub.sqlite') : undefined);
  return out;
}

/** What is missing on the host itself, said the way its dashboard does. Everything would be lost on a redeploy without a volume. */
export function hostProblems(env: NodeJS.ProcessEnv): string[] {
  if (!env.RAILWAY_PROJECT_ID) return [];
  const out: string[] = [];
  if (!env.RAILWAY_VOLUME_MOUNT_PATH) out.push('this Railway service has no volume, so every redeploy would lose your boards and pledges: right-click the service, Attach Volume, mount path /app/data');
  if (!env.PUBLIC_URL?.trim()) out.push('this Railway service has no public address yet: Settings, Networking, Generate Domain, then redeploy');
  return out;
}

Object.assign(process.env, hostDefaults(process.env));
