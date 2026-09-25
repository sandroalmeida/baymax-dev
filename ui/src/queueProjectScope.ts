/** Apply an asynchronous queue edit only while its initiating project remains selected. */
export async function runProjectScoped<T>(
  projectId: string,
  getActiveProjectId: () => string,
  request: () => Promise<T>,
  onSuccess: (value: T) => void,
  onFailure: (error: unknown) => void,
): Promise<void> {
  try {
    const value = await request();
    if (getActiveProjectId() === projectId) onSuccess(value);
  } catch (error) {
    if (getActiveProjectId() === projectId) onFailure(error);
  }
}
