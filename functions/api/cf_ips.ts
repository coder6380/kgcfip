import { normalizeIpv4Cidr, parseIpv4CidrList } from '../../src/utils/ipRange.ts';
import { getCustomIpProviders, LEGACY_CUSTOM_PROVIDER_ID, type CustomIpProvider } from '../../src/utils/customIpProviders.ts';

interface Env {
    IP_KV: KVNamespace;
}

// Define types for better safety
interface CloudflareIPsResponse {
    result: {
        ipv4_cidrs: string[];
        ipv6_cidrs: string[];
        etag: string;
    };
    success: boolean;
    errors: any[];
    messages: any[];
}

interface StoredCloudflareIPs {
    ipv4_cidrs: string[];
    cm_cidrs: string[];
    custom_ipv4_cidrs?: string[];
    custom_ipv4_cidr_text?: string;
    /** 新版自定义服务商分组。 */
    custom_providers?: CustomIpProvider[];
    etag: string;
}

// Helper for JSON responses
const jsonResponse = (data: any, status = 200, headers: HeadersInit = {}) => {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...headers, 'Content-Type': 'application/json' },
    });
};

export const onRequestGet: PagesFunction<Env> = async (context) => {
    const { env } = context;
    try {
        const cached = await env.IP_KV.get<StoredCloudflareIPs>("CF_IPS_DATA", "json");
        return jsonResponse(cached ? {
            ...cached,
            custom_ipv4_cidrs: cached.custom_ipv4_cidrs || [],
            custom_ipv4_cidr_text: cached.custom_ipv4_cidr_text ?? (cached.custom_ipv4_cidrs || []).join('\n'),
            custom_providers: getCustomIpProviders(cached),
        } : null);
    } catch (e) {
        return jsonResponse({ message: (e as Error).message }, 500);
    }
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
    const { env } = context;
    try {
        const cached = await env.IP_KV.get<StoredCloudflareIPs>("CF_IPS_DATA", "json");

        const headers: HeadersInit = {};
        if (cached?.etag) {
            headers['If-None-Match'] = cached.etag;
        }

        const [cfResp, cmResp] = await Promise.all([
            fetch("https://api.cloudflare.com/client/v4/ips", { headers }),
            fetch("https://raw.githubusercontent.com/cmliu/cmliu/main/CF-CIDR.txt")
        ]);

        if (!cfResp.ok) throw new Error(`Cloudflare API request failed with status ${cfResp.status}`);

        const data = await cfResp.json<CloudflareIPsResponse>();
        
        let cmCidrs: string[] = [];
        if (cmResp.ok) {
            const text = await cmResp.text();
            cmCidrs = text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
        }

        if (data.success) {
            const result = {
                ipv4_cidrs: data.result.ipv4_cidrs,
                cm_cidrs: cmCidrs,
                custom_ipv4_cidrs: cached?.custom_ipv4_cidrs || [],
                custom_ipv4_cidr_text: cached?.custom_ipv4_cidr_text ?? (cached?.custom_ipv4_cidrs || []).join('\n'),
                custom_providers: getCustomIpProviders(cached),
                etag: data.result.etag
            };
            await env.IP_KV.put("CF_IPS_DATA", JSON.stringify(result));
            return jsonResponse(result);
        }
        return jsonResponse({ message: "Failed to fetch from Cloudflare API", errors: data.errors }, 500);
    } catch (e) {
        return jsonResponse({ message: (e as Error).message }, 500);
    }
}

export const onRequestPatch: PagesFunction<Env> = async (context) => {
    const { request, env } = context;
    try {
        const body = await request.json() as {
            custom_ipv4_cidrs?: unknown;
            custom_ipv4_cidr_text?: unknown;
            custom_provider?: unknown;
            delete_custom_provider_id?: unknown;
            reorder_custom_provider_ids?: unknown;
        };
        const cached = await env.IP_KV.get<StoredCloudflareIPs>('CF_IPS_DATA', 'json');
        const providers = getCustomIpProviders(cached);

        if (body.reorder_custom_provider_ids !== undefined) {
            const orderedIds = body.reorder_custom_provider_ids;
            if (!Array.isArray(orderedIds)
                || orderedIds.length !== providers.length
                || orderedIds.some(id => typeof id !== 'string')
                || new Set(orderedIds).size !== providers.length
                || providers.some(provider => !orderedIds.includes(provider.id))) {
                return jsonResponse({ message: '服务商顺序数据无效' }, 400);
            }
            const providerMap = new Map(providers.map(provider => [provider.id, provider]));
            const reordered = (orderedIds as string[]).map(id => providerMap.get(id)!);
            const legacy = reordered.find(item => item.id === LEGACY_CUSTOM_PROVIDER_ID);
            const updated: StoredCloudflareIPs = {
                ipv4_cidrs: cached?.ipv4_cidrs || [], cm_cidrs: cached?.cm_cidrs || [], etag: cached?.etag || '',
                custom_providers: reordered,
                custom_ipv4_cidrs: legacy?.cidrs || [], custom_ipv4_cidr_text: legacy?.text || '',
            };
            await env.IP_KV.put('CF_IPS_DATA', JSON.stringify(updated));
            return jsonResponse(updated);
        }

        if (body.delete_custom_provider_id !== undefined) {
            if (typeof body.delete_custom_provider_id !== 'string' || !providers.some(item => item.id === body.delete_custom_provider_id)) {
                return jsonResponse({ message: '自定义服务商不存在' }, 400);
            }
            const remaining = providers.filter(item => item.id !== body.delete_custom_provider_id);
            const legacy = remaining.find(item => item.id === LEGACY_CUSTOM_PROVIDER_ID);
            const updated: StoredCloudflareIPs = {
                ipv4_cidrs: cached?.ipv4_cidrs || [], cm_cidrs: cached?.cm_cidrs || [], etag: cached?.etag || '',
                custom_providers: remaining,
                custom_ipv4_cidrs: legacy?.cidrs || [], custom_ipv4_cidr_text: legacy?.text || '',
            };
            await env.IP_KV.put('CF_IPS_DATA', JSON.stringify(updated));
            return jsonResponse(updated);
        }

        let providerId = LEGACY_CUSTOM_PROVIDER_ID;
        let providerName = providers.find(item => item.id === providerId)?.name || '自定义';
        let normalized: string[];
        let sourceText: string;

        if (body.custom_provider !== undefined) {
            if (!body.custom_provider || typeof body.custom_provider !== 'object') {
                return jsonResponse({ message: '自定义服务商格式无效' }, 400);
            }
            const provider = body.custom_provider as Record<string, unknown>;
            if (typeof provider.id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(provider.id)
                || typeof provider.name !== 'string' || !provider.name.trim() || provider.name.trim().length > 50
                || typeof provider.text !== 'string' || provider.text.length > 100_000) {
                return jsonResponse({ message: '服务商名称、标识或网段文本无效' }, 400);
            }
            providerId = provider.id;
            providerName = provider.name.trim();
            sourceText = provider.text;
            const parsed = parseIpv4CidrList(sourceText);
            if (parsed.invalidEntries.length > 0) {
                return jsonResponse({ message: `无效的 IPv4/CIDR: ${parsed.invalidEntries[0]}` }, 400);
            }
            normalized = parsed.cidrs;
        } else if (body.custom_ipv4_cidr_text !== undefined) {
            if (typeof body.custom_ipv4_cidr_text !== 'string' || body.custom_ipv4_cidr_text.length > 100_000) {
                return jsonResponse({ message: '自定义网段文本无效或超过长度限制' }, 400);
            }
            sourceText = body.custom_ipv4_cidr_text;
            const parsed = parseIpv4CidrList(sourceText);
            if (parsed.invalidEntries.length > 0) {
                return jsonResponse({ message: `无效的 IPv4/CIDR: ${parsed.invalidEntries[0]}` }, 400);
            }
            normalized = parsed.cidrs;
        } else {
            if (!Array.isArray(body.custom_ipv4_cidrs) || body.custom_ipv4_cidrs.length > 500) {
                return jsonResponse({ message: '自定义网段格式无效' }, 400);
            }

            normalized = [];
            for (const value of body.custom_ipv4_cidrs) {
                if (typeof value !== 'string') return jsonResponse({ message: '自定义网段必须是 IPv4 或 CIDR 文本' }, 400);
                const cidr = normalizeIpv4Cidr(value);
                if (!cidr) return jsonResponse({ message: `无效的 IPv4/CIDR: ${value}` }, 400);
                normalized.push(cidr);
            }
            normalized = Array.from(new Set(normalized));
            sourceText = normalized.join('\n');
        }

        if (normalized.length > 500) {
            return jsonResponse({ message: '自定义网段最多保存 500 段' }, 400);
        }

        if (providers.some(item => item.id !== providerId && item.name.toLocaleLowerCase() === providerName.toLocaleLowerCase())) {
            return jsonResponse({ message: '服务商名称已存在' }, 400);
        }
        const provider: CustomIpProvider = { id: providerId, name: providerName, cidrs: normalized, text: sourceText };
        const index = providers.findIndex(item => item.id === providerId);
        if (index === -1) providers.push(provider);
        else providers[index] = provider;
        const legacy = providers.find(item => item.id === LEGACY_CUSTOM_PROVIDER_ID);
        // 同步旧字段，避免旧客户端误读其他服务商的网段。
        const updated: StoredCloudflareIPs = {
            ipv4_cidrs: cached?.ipv4_cidrs || [],
            cm_cidrs: cached?.cm_cidrs || [],
            etag: cached?.etag || '',
            custom_providers: providers,
            custom_ipv4_cidrs: legacy?.cidrs || [],
            custom_ipv4_cidr_text: legacy?.text || '',
        };
        await env.IP_KV.put('CF_IPS_DATA', JSON.stringify(updated));
        return jsonResponse(updated);
    } catch (error) {
        return jsonResponse({ message: (error as Error).message }, 500);
    }
};
