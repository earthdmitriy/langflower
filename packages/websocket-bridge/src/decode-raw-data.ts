import type { RawData } from 'ws';

/** Decodes a `ws` message payload (Buffer, ArrayBuffer or Buffer[]) as UTF-8 text. */
export const decodeRawData = (data: RawData): string => {
	if (Array.isArray(data)) {
		return Buffer.concat(data).toString('utf8');
	}
	if (data instanceof ArrayBuffer) {
		return Buffer.from(data).toString('utf8');
	}
	return data.toString('utf8');
};
