import {
	assertToolMetaCoverage,
	buildToolCatalog,
} from './build-tool-catalog.js';
import { createInstanceSessionPool } from './instance-session-pool.js';
import { runMcpStdioServer } from './mcp-stdio-server.js';

const main = async (): Promise<void> => {
	assertToolMetaCoverage();
	const pool = createInstanceSessionPool();
	const tools = buildToolCatalog();

	process.stderr.write(
		`[langflower-mcp] idle until a tool names an instance id (${String(tools.length)} tools)\n`,
	);

	await runMcpStdioServer({ pool, tools });
};

main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`[langflower-mcp] fatal: ${message}\n`);
	process.exit(1);
});
