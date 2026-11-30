/** 一个具名自定义网段分组，原始文本用于保留注释和编辑格式。 */
export interface CustomIpProvider {
    /** 分组的稳定标识。 */
    id: string;
    /** 用户显示的服务商名称。 */
    name: string;
    /** 经规范化和去重的 IPv4 网段。 */
    cidrs: string[];
    /** 用户输入的原始网段文本。 */
    text: string;
}

/** 旧版单一自定义网段对应的稳定分组标识。 */
export const LEGACY_CUSTOM_PROVIDER_ID = 'legacy-custom';

/** 可包含旧版字段或新版分组的网段数据。 */
export interface CustomProviderData {
    custom_providers?: CustomIpProvider[];
    custom_ipv4_cidrs?: string[];
    custom_ipv4_cidr_text?: string;
}

/**
 * 读取自定义分组，旧版数据在内存中映射为默认分组。
 *
 * @param data 已保存的网段数据，允许尚未初始化。
 * @returns 可供展示和测速使用的服务商分组。
 */
export function getCustomIpProviders(data: CustomProviderData | null | undefined): CustomIpProvider[] {
    if (!data) return [];
    // 空数组也是已迁移状态，避免删除最后一个分组后复活旧数据。
    if (Array.isArray(data.custom_providers)) return data.custom_providers;
    const cidrs = data.custom_ipv4_cidrs || [];
    const text = data.custom_ipv4_cidr_text ?? cidrs.join('\n');
    return cidrs.length || text ? [{ id: LEGACY_CUSTOM_PROVIDER_ID, name: '自定义', cidrs, text }] : [];
}
