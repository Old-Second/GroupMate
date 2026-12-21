import { readResourceKeys } from '../agent/tools/resource-key.js';
import { boundedJson, fixedOriginPolicy, invalidArguments, isToolResult, parseJsonResponse, readOnlyDefinition, request, textResult, upstreamFailure } from './query-tool-support.js';
const inputSchema = {
    type: 'object', properties: { city: { type: 'string' } },
    required: ['city'], additionalProperties: false
};
export function createWeatherTool(options) {
    const api = fixedOriginPolicy(options.apiBaseUrl, ['/v3/config/district', '/v3/weather/weatherInfo']);
    const openMeteoGeo = fixedOriginPolicy('https://geocoding-api.open-meteo.com', ['/v1/search']);
    const openMeteoForecast = fixedOriginPolicy('https://api.open-meteo.com', ['/v1/forecast']);
    const queryOpenMeteo = async (city, signal) => {
        const geoResponse = await request(options.policyFetch, {
            url: `${openMeteoGeo.origin}/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`,
            policy: openMeteoGeo.policy, timeoutMs: 10_000, signal
        });
        if (isToolResult(geoResponse))
            return geoResponse;
        const geoJson = parseJsonResponse(geoResponse);
        if (isToolResult(geoJson))
            return geoJson;
        const results = geoJson?.results;
        const loc = Array.isArray(results) && results[0] !== null && typeof results[0] === 'object'
            ? results[0]
            : undefined;
        const lat = typeof loc?.latitude === 'number' ? loc.latitude : Number.NaN;
        const lon = typeof loc?.longitude === 'number' ? loc.longitude : Number.NaN;
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
            return upstreamFailure('未找到对应的天气区域。', false);
        }
        const forecastUrl = `${openMeteoForecast.origin}/v1/forecast` +
            `?latitude=${encodeURIComponent(String(lat))}&longitude=${encodeURIComponent(String(lon))}` +
            '&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m' +
            '&timezone=auto';
        const weatherResponse = await request(options.policyFetch, {
            url: forecastUrl, policy: openMeteoForecast.policy, timeoutMs: 10_000, signal
        });
        if (isToolResult(weatherResponse))
            return weatherResponse;
        const weatherJson = parseJsonResponse(weatherResponse);
        if (isToolResult(weatherJson))
            return weatherJson;
        const record = weatherJson;
        if (record.current === undefined || record.current === null || typeof record.current !== 'object') {
            return upstreamFailure('天气服务暂时没有可用数据。', false);
        }
        const cityName = [loc?.name, loc?.admin1, loc?.country]
            .filter((part) => typeof part === 'string' && part.trim() !== '')
            .join(', ') || city;
        return textResult(boundedJson({
            city: cityName,
            source: 'open-meteo',
            weather: record.current,
            units: record.current_units
        }));
    };
    return readOnlyDefinition({
        name: 'weather', description: '查询国内外指定城市或区县的实时天气（优先使用高德天气，未配置或海外城市自动使用 Open-Meteo）。',
        inputSchema, network: 'fixed_hosts', retrySafe: true,
        resourceKeys: input => readResourceKeys('weather', input),
        execute: async (input, context) => {
            const city = String(input.city ?? '').trim();
            if (city === '')
                return invalidArguments('天气查询地点不能为空。');
            if (options.apiKey !== '') {
                const districtResponse = await request(options.policyFetch, {
                    url: `${api.origin}/v3/config/district?keywords=${encodeURIComponent(city)}&subdistrict=1&key=${encodeURIComponent(options.apiKey)}`,
                    policy: api.policy, timeoutMs: 10_000, signal: context.signal
                });
                if (!isToolResult(districtResponse)) {
                    const districtJson = parseJsonResponse(districtResponse);
                    if (!isToolResult(districtJson)) {
                        const districts = districtJson?.districts;
                        const first = Array.isArray(districts) && districts[0] !== null && typeof districts[0] === 'object'
                            ? districts[0] : undefined;
                        const adcode = typeof first?.adcode === 'string' ? first.adcode : '';
                        if (adcode !== '') {
                            const weatherResponse = await request(options.policyFetch, {
                                url: `${api.origin}/v3/weather/weatherInfo?city=${encodeURIComponent(adcode)}&key=${encodeURIComponent(options.apiKey)}`,
                                policy: api.policy, timeoutMs: 10_000, signal: context.signal
                            });
                            if (!isToolResult(weatherResponse)) {
                                const weatherJson = parseJsonResponse(weatherResponse);
                                if (!isToolResult(weatherJson)) {
                                    const lives = weatherJson?.lives;
                                    if (Array.isArray(lives) && lives.length > 0) {
                                        return textResult(boundedJson({ city: first?.name ?? city, weather: lives[0] }));
                                    }
                                }
                            }
                        }
                    }
                }
                if (context.signal.aborted) {
                    return upstreamFailure('天气查询已取消。', false);
                }
            }
            return await queryOpenMeteo(city, context.signal);
        }
    });
}
