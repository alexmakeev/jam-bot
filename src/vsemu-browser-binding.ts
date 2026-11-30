const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
export const vsemuCandidateBrowserHost = "http://127.0.0.1:4183";
export const vsemuCandidateBrowserUrl = (revision: string, artifact: string) =>
	vsemuCandidateBrowserHost + "/__jam_review?candidate=" + revision + "&artifact=" + artifact;

export function privateVsemuBrowserHost(host: string) {
	return /^(?:127\.0\.0\.1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})$/.test(host) &&
		host.split(".").every(part=>Number(part)<=255);
}

export interface VsemuBrowserLease {
	endpoint: string;
	token: string;
	marker: string;
	revision: string;
	artifact: {digest: string; tree: string};
	expiresAt: number;
	catalog?: true;
}

export interface VsemuBrowserEvidence {
	revision: string;
	artifact: string;
	navigated: true;
	snapshot: true;
	catalog?: "home-family-draft-navigation";
}

export function validateVsemuBrowserLease(lease: VsemuBrowserLease, revision: string, artifact: {digest:string;tree:string}) {
	if (!lease || !artifact || !sha.test(revision) || !sha.test(artifact.tree) || !digest.test(artifact.digest) ||
		lease.revision!==revision || lease.artifact?.digest!==artifact.digest || lease.artifact?.tree!==artifact.tree ||
		!digest.test(lease.token) || !digest.test(lease.marker) || lease.token===lease.marker ||
		(lease.catalog !== undefined && lease.catalog !== true) ||
		!Number.isSafeInteger(lease.expiresAt) || lease.expiresAt<=Date.now() ||
		lease.expiresAt>Date.now()+25*60_000)
		throw Error("Vsemu browser lease differs from the approved candidate");
	const endpoint=new URL(lease.endpoint);
	if (endpoint.protocol!=="http:" || !privateVsemuBrowserHost(endpoint.hostname) || !endpoint.port ||
		endpoint.pathname!=="/" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
		throw Error("Vsemu browser bridge is outside its private route");
	return lease;
}

export async function callVsemuBrowser(lease: VsemuBrowserLease, operation: "navigate"|"snapshot"|"attest"|"close", url?: string) {
	const result=await fetch(new URL(operation,lease.endpoint),{
		method:"POST", redirect:"error", signal:AbortSignal.timeout(operation==="navigate"?40_000:5_000),
		headers:{authorization:"Bearer "+lease.token,"content-type":"application/json"},
		body:JSON.stringify(url===undefined?{}:{url}),
	});
	if (!result.ok) throw Error("Scoped Vsemu browser rejected "+operation);
	return result.json();
}

export function verifyVsemuBrowserVerdict(output:string, lease:VsemuBrowserLease, proof: VsemuBrowserEvidence) {
	const lines=output.trimEnd().split("\n");
	if (lines.pop()!=="Browser proof: "+lease.marker || proof.revision!==lease.revision ||
		proof.artifact!==lease.artifact.digest || proof.navigated!==true || proof.snapshot!==true ||
		(lease.catalog && proof.catalog!=="home-family-draft-navigation"))
		throw Error("The Integrator did not return the original scoped Vsemu browser proof");
	return {output:lines.join("\n").trimEnd(),browserEvidence:proof};
}
