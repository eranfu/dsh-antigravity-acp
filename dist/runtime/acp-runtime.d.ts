import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess';
import { AgentLink, AGY_CLIENT_CAPABILITIES } from '../protocol/agent-link.js';
import type { AgentLinkHandlers } from '../protocol/agent-link.js';
import type { AntigravityHostConfig } from '../settings.js';
import type { ResolvedAccount } from '../accounts/types.js';
export { AGY_CLIENT_CAPABILITIES };
export interface AcpRuntimeLog {
    info(message: string): void;
}
export interface AcpRuntimeManagerOptions {
    subprocess: SubprocessRuntime;
    readConfig: () => AntigravityHostConfig;
    resolveAccount: () => ResolvedAccount;
    /** 判断指定链路是否仍有在途对话；切换账号时用于保护旧链路优雅排空。 */
    isLinkBusy?: (link: AgentLink) => boolean;
    log?: AcpRuntimeLog;
    /** 仅测试覆写：检查 Windows Low 完整性。 */
    checkLowIntegrity?: (executable: string) => Promise<boolean>;
}
export declare class AcpRuntimeManager {
    #private;
    constructor(options: AcpRuntimeManagerOptions);
    get retiredCount(): number;
    /** 获取当前账号对应的可用 `AgentLink`（按需冷启动，同账号并发调用汇聚到同一次启动）。 */
    getLink(handlers: AgentLinkHandlers, signal?: AbortSignal): Promise<AgentLink>;
    /** 账号变更或重新登录后调用：立即将旧账号链路转入排空队列，空闲即回收。 */
    retireIfAccountChanged(): Promise<void>;
    /** 热修改 `proxyUrl` 后调用：将携带旧代理环境变量的共享进程优雅排空，新回合按新代理冷启动。 */
    retireIfProxyChanged(): Promise<void>;
    /** 排空已退位且不再繁忙的旧账号链路（在回合结束或切账号时触发）。 */
    drainRetired(): Promise<void>;
    /** 回收指定链路及其受管进程；旧链接调用不能误伤后来者。 */
    recycle(link: AgentLink): Promise<void>;
    /** 插件卸载清理闭环：先切断链路/进程，再等待全部在途启动收尾，最后释放全部临时目录。 */
    dispose(): Promise<void>;
}
