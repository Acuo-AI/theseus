import { basename } from "node:path";
import {
	errors,
	failure,
	FileError,
	fileSpace,
	textContent,
	type FileScope,
} from "./file-paths.ts";

export function selectAttachment(scope: FileScope, path: string) {
	try {
		const target = fileSpace(scope).locate(path, "select");
		if (target.type !== "file") throw new FileError(errors.file);
		return {
			name: basename(path),
			read() {
				try {
					return textContent(target.read()).text;
				} catch (error) {
					throw failure(error);
				}
			},
		};
	} catch (error) {
		throw failure(error);
	}
}

export type Attachment = ReturnType<typeof selectAttachment>;

export function attachmentContext(
	files: readonly Attachment[],
	stdin?: string,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	if (!files.length) return stdin;
	const attachments = files.map((file) => {
		signal?.throwIfAborted();
		return { name: file.name, content: file.read() };
	});
	signal?.throwIfAborted();
	return JSON.stringify({ attachments, stdin });
}
