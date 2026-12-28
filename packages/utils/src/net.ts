/* oxlint-disable eslint/no-restricted-imports -- this boundary owns socket handshakes */
import { errorMonitor } from "node:events";
import net from "node:net";
import { holdHostWork } from "./host-work";

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = new Proxy(connect, {
	apply(target, socket: net.Socket, args) {
		const release = holdHostWork("socket connect");
		const stop = () => {
			socket.off("connect", stop);
			socket.off("close", stop);
			socket.off(errorMonitor, stop);
			release();
		};
		socket.once("connect", stop);
		socket.once("close", stop);
		socket.once(errorMonitor, stop);
		try {
			return Reflect.apply(target, socket, args);
		} catch (error) {
			stop();
			throw error;
		}
	},
});

export * from "node:net";
export default net;
