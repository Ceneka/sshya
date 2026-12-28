import { $ } from 'bun';
import { HOSTS } from './hosts';

export type Arm = 'ssh-notes' | 'ssh-config' | 'sshya-cli' | 'sshya-mcp';
const serverName = (stack: string, alias: string) => `sshyab-${stack}-${alias}`;
export const clientName = (stack: string) => `sshyab-${stack}-client`;
const net = (stack: string) => `sshyab-${stack}`;

/** Runs a command in a server container as root; used only by reset and verifiers. */
export const onServer = async (stack: string, alias: string, cmd: string) => {
  const r = await $`docker exec ${serverName(stack, alias)} bash -c ${cmd}`.nothrow().quiet();
  return { code: r.exitCode, out: r.stdout.toString() };
};
export const onClient = async (stack: string, cmd: string) => {
  const r = await $`docker exec -u dev -w /home/dev ${clientName(stack)} bash -c ${cmd}`.nothrow().quiet();
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

export async function down(stack: string) {
  const names = [clientName(stack), ...HOSTS.map(h => serverName(stack, h.alias))];
  await $`docker rm -f ${names}`.nothrow().quiet();
  await $`docker network rm ${net(stack)}`.nothrow().quiet();
}
export async function up(stack: string) {
  await down(stack);
  await $`docker network create ${net(stack)}`.quiet();
  await Promise.all(HOSTS.map(h => $`docker run -d --init --name ${serverName(stack, h.alias)} --hostname ${h.alias} --network ${net(stack)} --network-alias ${h.host} -e ROLE=${h.alias} -e LOGIN=${h.user} -e PORT=${h.port} -e KEY=${h.key} -e DOWN=${h.down ? '1' : ''} sshya-bench-server`.quiet()));
}
/** Every run starts from seeded servers and a brand-new workstation. */
export async function reset(stack: string, arm: Arm, rttMs: number) {
  await Promise.all([
    ...HOSTS.map(h => $`docker exec ${serverName(stack, h.alias)} /lab/server-reset.sh`.quiet()),
    (async () => {
      await $`docker rm -f ${clientName(stack)}`.nothrow().quiet();
      await $`docker run -d --init --name ${clientName(stack)} --hostname workstation --cap-add NET_ADMIN --network ${net(stack)} -e ARM=${arm} -e RTT_MS=${rttMs} ${process.env.BENCH_CLIENT_IMAGE ?? 'sshya-bench-client'}`.quiet();
      for (let i = 0; i < 100; i++) {
        if ((await $`docker exec ${clientName(stack)} test -f /lab/ready`.nothrow().quiet()).exitCode === 0) return;
        await Bun.sleep(50);
      }
      throw new Error('client not ready');
    })(),
  ]);
}
