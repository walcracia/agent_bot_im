const authRequired = () => Object.assign(new Error('QA_AUTH_REQUIRED'), { code: 'QA_AUTH_REQUIRED' });

/** Shared by every QA read, including worker metadata. State belongs to the coordinator ledger. */
export class QaAuthSession {
  constructor(client) {
    this.client = client;
    this.getState = () => ({ state: 'ready' });
    this.onRequired = async () => {};
    this.notice = null; this.login = null;
  }
  bind({ getState, onRequired }) {
    this.getState = getState; this.onRequired = onRequired;
  }
  get loggingIn() { return Boolean(this.login); }
  check() { return this.callTool('projects_list', { search: '', pageIndex: 1, pageSize: 1, sortBy: 'id', sortOrder: 'ASC' }); }
  async callTool(name, args) {
    if (this.getState()?.state !== 'ready') throw authRequired();
    try { return await this.client.callTool(name, args); }
    catch (cause) {
      if (cause?.code === 'QA_AUTH_REQUIRED') {
        this.notice ??= Promise.resolve().then(() => this.onRequired(cause.code)).finally(() => { this.notice = null; });
        await this.notice;
      }
      throw cause;
    }
  }
  authenticate() {
    if (!this.login) this.login = Promise.resolve().then(() => this.client.authenticate()).finally(() => { this.login = null; });
    return this.login;
  }
}
