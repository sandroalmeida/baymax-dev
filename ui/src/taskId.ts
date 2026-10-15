/** Decode the task separator for labels while keeping persisted IDs stable for queue actions. */
export function displayTaskId(id: string): string {
  return id.replace(/&(?:middot|#0*183|#x0*b7);/gi, '·');
}
