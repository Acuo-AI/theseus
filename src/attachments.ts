import { basename } from "node:path";
import { fileRecords } from "./file-records.ts";
import {
	errors,
	failure,
	FileError,
	fileSpace,
	inside,
	textContent,
	type FileScope,
} from "./file-paths.ts";

export function selectAttachment(scope: FileScope, path: string) {
	try {
		const space = fileSpace(scope);
		const target = space.locate(path, "select");
		if (target.type !== "file") throw new FileError(errors.file);
		return {
			name: basename(path),
			remember(runId: string) {
				if (inside(space.root, target.target))
					fileRecords(space.root, space.directory).attach(runId, path, target);
			},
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
