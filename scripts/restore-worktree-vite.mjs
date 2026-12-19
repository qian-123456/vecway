// Serve only the surviving native window. Do not start another Tauri or mobile build.
import { createServer } from "vite";

const owner = Number(process.argv[2]);
const port = Number(process.env.VITE_PORT);
process.kill(owner, 0);
const server = await createServer({ server: { host: "localhost", port, strictPort: true } });
await server.listen();
const timer = setInterval(() => {
	try {
		process.kill(owner, 0);
	} catch {
		clearInterval(timer);
		void server.close();
	}
}, 1000);
