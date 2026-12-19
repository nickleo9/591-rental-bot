/**
 * 591 租屋爬蟲（輕量版：axios + cheerio，不需要瀏覽器）
 * 2026/12 改寫：591 列表頁為伺服器端渲染，直接解析 HTML 即可，
 * 記憶體從 Playwright 的數百 MB 降到數十 MB。
 */

const axios = require('axios');
const cheerio = require('cheerio');
const pLimit = require('p-limit');

// 同一時間只跑一個爬蟲任務，避免排程與手動「搜尋」撞在一起
const limit = pLimit(1);

const HTTP = axios.create({
    timeout: 30000,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
        'Referer': 'https://rent.591.com.tw/'
    }
});

async function fetchHtml(url, retries = 2) {
    let lastErr;
    for (let i = 0; i <= retries; i++) {
        try {
            const res = await HTTP.get(url);
            return res.data;
        } catch (e) {
            lastErr = e;
            await new Promise(r => setTimeout(r, 3000 * (i + 1)));
        }
    }
    throw lastErr;
}

const SEARCH_CONFIG = {
    baseUrl: 'https://rent.591.com.tw/list',
    // 地區代碼
    regions: {
        taipei: 1,
        newTaipei: 3
    },
    // 行政區代碼 (Section IDs)，同時支援「中山區」與「中山」兩種寫法
    sections: (() => {
        const map = {
            '中正': 1, '大同': 2, '中山': 3, '松山': 4, '大安': 5, '萬華': 6,
            '信義': 7, '士林': 8, '北投': 9, '內湖': 10, '南港': 11, '文山': 12,
            '板橋': 26, '汐止': 27, '深坑': 28, '石碇': 29, '瑞芳': 30, '平溪': 31,
            '雙溪': 32, '貢寮': 33, '新店': 34, '坪林': 35, '烏來': 36, '永和': 37,
            '中和': 38, '土城': 39, '三峽': 40, '樹林': 41, '鶯歌': 42, '三重': 43,
            '新莊': 44, '泰山': 45, '林口': 46, '蘆洲': 47, '五股': 48, '八里': 49,
            '淡水': 50, '三芝': 51, '石門': 52, '金山': 53, '萬里': 54
        };
        const out = {};
        for (const [k, v] of Object.entries(map)) { out[k + '區'] = v; out[k] = v; }
        return out;
    })(),
    filters: {
        nearSubway: 'near_subway',
        canCook: 'cook'
    }
};

/**
 * 建立搜尋 URL
 * @param {number} region - 縣市代碼 (1: 台北, 3: 新北)
 * @param {number|string} section - 行政區代碼 (可選)
 */
function buildSearchUrl(region, section, minRent, maxRent, keywords = '') {
    const params = new URLSearchParams({
        region: region.toString(),
        price: `${minRent}_${maxRent}`,
        other: `${SEARCH_CONFIG.filters.nearSubway},${SEARCH_CONFIG.filters.canCook}`
    });
    if (section) params.append('section', section.toString());
    if (keywords) params.append('keywords', keywords);
    return `${SEARCH_CONFIG.baseUrl}?${params.toString()}`;
}

/**
 * 從列表頁 HTML 解析物件（獨立出來方便用 dump 檔離線測試）
 */
function parseListingsHtml(html) {
    const $ = cheerio.load(html);
    const results = [];

    $('.item[data-id]').each((index, el) => {
        const item = $(el);
        const id = item.attr('data-id');
        const titleEl = item.find('.item-info-title a').first();
        const title = titleEl.text().trim();
        const price = parseInt(item.find('.item-info-price strong').first().text().replace(/[^\d]/g, ''), 10) || 0;

        let address = '', subway = '', layout = '';
        item.find('.item-info-txt').each((i, t) => {
            const text = $(t).text().replace(/\s+/g, ' ').trim();
            if (!layout && /房|坪|樓|F\//.test(text) && !text.includes('瀏覽')) layout = text;
            else if (!subway && /公尺|捷運|站/.test(text)) subway = text;
            else if (!address && /區-|路|街/.test(text)) address = text;
        });

        const tags = item.find('.item-info-tag span, .item-tag span, .tag')
            .map((i, t) => $(t).text().trim()).get().filter(Boolean);

        const images = [];
        item.find('img').each((i, img) => {
            const src = $(img).attr('data-src') || $(img).attr('src') || '';
            if (src.startsWith('http') && !src.includes('placeholder') && !/\.gif/i.test(src) && !images.includes(src)) {
                images.push(src);
            }
        });

        if (id && title && price > 0) {
            results.push({
                id, title, price, address, layout, tags, subway,
                image: images[0] || '',
                images,
                url: `https://rent.591.com.tw/${id}`
            });
        }
    });

    return results;
}

/**
 * 爬取單一地區的租屋列表
 * 注意：失敗時會「丟出錯誤」，不再默默回傳空陣列，
 * 這樣「沒有物件」和「爬蟲壞了」才分得出來。
 */
async function scrapeRegion(region, section, minRent, maxRent) {
    const url = buildSearchUrl(region, section, minRent, maxRent, '乾濕分離');
    const html = await fetchHtml(url);
    const listings = parseListingsHtml(html);
    // 頁面完全沒有物件容器 → 可能被擋或改版
    if (listings.length === 0 && !html.includes('item-info') && !html.includes('empty')) {
        throw new Error('頁面結構異常（可能被擋或 591 改版）');
    }
    return listings;
}

/**
 * 取得物件詳細資訊（保留介面相容，第一個參數已不使用）
 */
async function getListingDetails(_page, url) {
    try {
        const $ = cheerio.load(await fetchHtml(url));
        const equipments = $('.service-list-item, .facility span, .icon-item')
            .map((i, el) => $(el).text().trim()).get().filter(Boolean);
        const description = $('.house-intro, .description, .info-content').first().text().trim();
        return {
            equipments,
            description: description.substring(0, 500),
            hasDryWetSeparation: description.includes('乾濕分離') || equipments.some(e => e.includes('乾濕分離')),
            subwayDistance: $('.traffic-info, .metro-info, .subway-distance').first().text().trim()
        };
    } catch (e) {
        console.error(`取得詳情失敗: ${url}`, e.message);
        return null;
    }
}

/**
 * 主要爬蟲函數（回傳格式與舊版相同：{ listings, logs }，另外多了 stats）
 */
async function scrape591Core(options = {}) {
    const {
        targets = [
            { region: 1, section: 1, name: '台北市-中正區' },
            { region: 1, section: 3, name: '台北市-中山區' },
            { region: 1, section: 2, name: '台北市-大同區' },
            { region: 3, section: 37, name: '新北市-永和區' }
        ],
        minRent = 8000,
        maxRent = 12000,
        maxResults = 20,
        onProgress = null
    } = options;

    console.log('🚀 開始爬取 591 租屋網（輕量版）...');
    if (onProgress) onProgress('🚀 爬蟲啟動中...');
    console.log(`📊 條件: 租金 ${minRent}-${maxRent} 元`);
    console.log(`📍 目標區域: ${targets.map(t => t.name).join(', ')}`);

    let allListings = [];
    const executionLogs = [];
    const stats = { regions: targets.length, failed: 0, scanned: 0 };

    for (const target of targets) {
        const logUrl = buildSearchUrl(target.region, target.section, minRent, maxRent, '乾濕分離');
        let logEntry = `🏙️ 正在爬取: ${target.name}\n📍 ${logUrl}`;
        if (onProgress) onProgress(`🏙️ 正在爬取: ${target.name}...`);

        try {
            const listings = await scrapeRegion(target.region, target.section, minRent, maxRent);
            listings.forEach(l => { l.region = target.name; });
            allListings = allListings.concat(listings);
            stats.scanned += listings.length;
            console.log(`   ${target.name} 找到 ${listings.length} 間`);
            logEntry += `\n   找到 ${listings.length} 間物件`;
            if (onProgress) onProgress(`✅ ${target.name} - 找到 ${listings.length} 間物件`);
        } catch (e) {
            stats.failed++;
            console.error(`❌ ${target.name} 爬取失敗: ${e.message}`);
            logEntry += `\n   ❌ 爬取失敗: ${e.message}`;
            if (onProgress) onProgress(`⚠️ ${target.name} 爬取失敗`);
        }
        executionLogs.push(logEntry);
        await new Promise(r => setTimeout(r, 2000)); // 避免請求過快
    }

    // 去除重複
    const seen = new Set();
    allListings = allListings.filter(l => (seen.has(l.id) ? false : seen.add(l.id)));
    if (allListings.length > maxResults) allListings = allListings.slice(0, maxResults);

    if (stats.failed === stats.regions) {
        executionLogs.push('🚨 所有地區都爬取失敗，請檢查 591 是否改版或被擋');
    }
    console.log(`✅ 總共找到 ${allListings.length} 間符合條件的物件（失敗地區 ${stats.failed}/${stats.regions}）`);
    executionLogs.push(`✅ 總共找到 ${allListings.length} 間符合條件的物件`);

    return { listings: allListings, logs: executionLogs, stats };
}

const scrape591 = (options) => limit(() => scrape591Core(options));

/**
 * 取得物件聯絡資訊（靜態 HTML 版本；電話若需點擊才顯示，可能抓不到，會回傳空字串）
 */
async function getContactInfo(listingId) {
    const url = `https://rent.591.com.tw/${listingId}`;
    console.log(`📞 正在抓取聯絡資訊: ${url}`);
    try {
        const $ = cheerio.load(await fetchHtml(url));
        const pageText = $('body').text().replace(/\s+/g, ' ');

        let phone = '';
        $('a[href^="tel:"], .phone button span span, [data-gtm-behavior="call"] span span, .phone-number, .phone-txt').each((i, el) => {
            if (phone) return;
            const t = ($(el).attr('href') || '').replace('tel:', '') || $(el).text();
            const clean = t.replace(/\s/g, '');
            if (/^0\d{2,3}-?\d{3,4}-?\d{3,4}(轉\d+)?$/.test(clean)) phone = clean;
        });

        let line = '';
        const lineBtn = $('.line-button, [data-gtm-behavior="line_friend"], .line-id').first();
        if (lineBtn.length) line = lineBtn.text().includes('LINE聯絡') ? '有LINE聯絡' : lineBtn.text().trim();
        const lineMatch = pageText.match(/LINE\s*[:：]\s*(\S+)/i);
        if (lineMatch) line = lineMatch[1];

        const landlordMatch = pageText.match(/(仲介|屋主|房東)\s*[:：]\s*([^\s(<]+)/);
        const landlordName = landlordMatch ? landlordMatch[2] : '';

        const title = $('h1').first().text().trim();
        const address = $('.address, .house-address, .detail-address').first().text().trim();

        const info = { phone, line, landlordName, title, address };
        console.log(`✅ 聯絡資訊: ${JSON.stringify(info)}`);
        return info;
    } catch (error) {
        console.error('❌ 抓取聯絡資訊失敗:', error.message);
        return { phone: '', line: '', landlordName: '' };
    }
}

module.exports = {
    scrape591,
    buildSearchUrl,
    getListingDetails,
    getContactInfo,
    parseListingsHtml,
    SEARCH_CONFIG
};
