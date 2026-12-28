export const taskLimit: number;
export function withPromptProof<T>(body:T):Promise<T & {prompt_sha256?:string}>;
