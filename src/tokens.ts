import { loadServers } from "./adapters/index.ts";
import { renewReadToken } from "./adapters/t3/renew-token.ts";
import { t3Server } from "./adapters/t3/server.ts";
import { CONF } from "./core/config/config.ts";
import { homeServer } from "./core/config/servers.ts";

const usage = "usage: chamberlain tokens renew [server]";

export async function main(argv: string[]): Promise<number> {
	if (argv.length === 1 && ["help", "--help", "-h"].includes(argv[0] ?? "")) {
		console.log(usage);
		return 0;
	}
	if (argv[0] !== "renew" || argv.length > 2 || argv[1]?.startsWith("-")) {
		console.error(usage);
		return 2;
	}
	const servers = loadServers();
	const name = argv[1];
	const server = name === undefined ? homeServer(servers) : servers.find((s) => s.name === name);
	if (!server) throw Error(`unknown server: ${name}`);
	if (server.adapter !== "t3") throw Error(`${server.name}: read-token renewal needs a T3 server`);
	await renewReadToken(CONF, t3Server(server));
	console.log(`Renewed the read token for ${server.name}.`);
	return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
