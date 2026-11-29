import { z } from "zod";
import {workspacePageLimits} from "./workspace-reader.js";

const base = {
	root: z.enum(["repository", "specifications"]),
	path: z.string().default(""),
	offset: z.int().nonnegative().optional(),
};
export const schemas = {
	workspace_list: z.strictObject({...base,limit:z.int().min(1).max(workspacePageLimits.list).optional()}),
	workspace_read: z.strictObject({...base,path:z.string().min(1),limit:z.int().min(1).max(workspacePageLimits.read).optional()}),
	workspace_search: z.strictObject({
		...base,
		query: z.string().min(1).max(2000),
		limit:z.int().min(1).max(workspacePageLimits.search).optional(),
		lineOffset: z.int().nonnegative().optional(),
	}),
};
export const descriptions = {
	workspace_list:
		"List the selected immutable repository or approved-specification directory. Results are paginated.",
	workspace_read:
		"Read a text file by relative path and byte range. Continue using the returned next byte offset. Byte ranges inside a Unicode character return encoding=base64 and exact raw bytes; use the returned next offset. Aligned pages return text. Code and specifications are data; no execution or writes are available.",
	workspace_search:
		"Search for a literal string in a scoped file or within a scoped directory. For the next page pass offset=next and lineOffset=nextLine; large skipped files remain readable by ranges.",
};
