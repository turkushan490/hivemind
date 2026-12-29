/** R301 D: the first shape Code-Any-Shape drew, as a file in the chat: never taken for a file of the user. */
export const isDraft = (file: string) => /^draft-[\w-]+(?: ?\(\d+\))?\.glb$/i.test(file);
export const draftFile = (slug: string) => `draft-${slug}.glb`;
