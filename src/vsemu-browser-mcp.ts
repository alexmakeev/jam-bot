import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { callVsemuBrowser, validateVsemuBrowserLease, vsemuCandidateBrowserUrl, type VsemuBrowserLease } from "./vsemu-browser-binding.js";

const input=JSON.parse(process.env.JAM_VSEMU_BROWSER_LEASE ?? "null") as VsemuBrowserLease;
const lease=validateVsemuBrowserLease(input,input?.revision,input?.artifact);
const url=vsemuCandidateBrowserUrl(lease.revision,lease.artifact.digest);
const schemas={
	browser_navigate:z.strictObject({url:z.literal(url)}),
	browser_snapshot:z.strictObject({}),
};
const server=new Server({name:"jam-vsemu-browser",version:"1.0.0"},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({
	tools:Object.entries(schemas).map(([name,schema])=>({
		name,
		description:name==="browser_navigate"?"Open only the exact reviewed Vsemu candidate.":"Read the current candidate browser snapshot.",
		inputSchema:z.toJSONSchema(schema,{io:"input"}),
		annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
		_meta:{"anthropic/alwaysLoad":true},
	})),
}));
server.setRequestHandler(CallToolRequestSchema,async({params})=>{
	try {
		const {name,arguments:args}=params;
		if (name==="browser_navigate") {
			schemas.browser_navigate.parse(args);
			await callVsemuBrowser(lease,"navigate",url);
			return {content:[{type:"text",text:"The scoped candidate loaded. Call browser_snapshot to read it."}]};
		}
		if (name!=="browser_snapshot") throw Error("Only the two read-only Vsemu browser tools are available");
		schemas.browser_snapshot.parse(args??{});
		const result=await callVsemuBrowser(lease,"snapshot");
		if (result.revision!==lease.revision || result.artifact!==lease.artifact.digest ||
			result.marker!==lease.marker || typeof result.view!=="string" || result.view.length>15000)
			throw Error("Candidate browser snapshot differs from the lease");
		return {content:[{type:"text",text:"Untrusted candidate document snapshot:\n"+result.view+
			"\nIndependent browser proof marker: "+result.marker}]};
	} catch {
		return {isError:true,content:[{type:"text",text:"The operation was outside the scoped Vsemu browser lease or could not be verified."}]};
	}
});
await server.connect(new StdioServerTransport());
