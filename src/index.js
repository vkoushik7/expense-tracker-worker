const SHEETS_SCOPE = ["https://www.googleapis.com/auth/spreadsheets"];
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_SHEETS_BASE_URL = "https://sheets.googleapis.com/v4/spreadsheets";
const TOKEN_REFRESH_SKEW_MS = 60_000;

let cachedGoogleAccessToken = null;
let cachedGoogleAccessTokenExpiresAt = 0;

function getConfig(env) {
    const config = {
        spreadsheetId: process.env.SPREADSHEET_ID,
        sheetName: process.env.SHEET_NAME,
        telegramToken: process.env.TELEGRAM_TOKEN,
        ownerChatId: process.env.OWNER_CHAT_ID,
        googleClientEmail: env.GOOGLE_CLIENT_EMAIL,
        googlePrivateKey: process.env.GOOGLE_PRIVATE_KEY,
    };

    for (const [key, value] of Object.entries(config)) {
        if (!value) {
            throw new Error(`Missing required binding: ${key}`);
        }
    }

    return config;
}

function encodeBase64Url(bytes) {
    const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = "";
    for (const byte of array) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeJsonBase64Url(value) {
    return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function pemToArrayBuffer(pem) {
    const base64 = pem
        .replace(/-----BEGIN PRIVATE KEY-----/g, "")
        .replace(/-----END PRIVATE KEY-----/g, "")
        .replace(/\s+/g, "");
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
}

async function getGoogleAccessToken(env) {
    if (cachedGoogleAccessToken && Date.now() < cachedGoogleAccessTokenExpiresAt - TOKEN_REFRESH_SKEW_MS) {
        return cachedGoogleAccessToken;
    }

    const { googleClientEmail, googlePrivateKey } = getConfig(env);
    const privateKey = await crypto.subtle.importKey(
        "pkcs8",
        pemToArrayBuffer(googlePrivateKey.replace(/\\n/g, "\n")),
        {
            name: "RSASSA-PKCS1-v1_5",
            hash: "SHA-256",
        },
        false,
        ["sign"]
    );

    const issuedAt = Math.floor(Date.now() / 1000);
    const payload = {
        iss: googleClientEmail,
        scope: SHEETS_SCOPE.join(" "),
        aud: GOOGLE_TOKEN_URL,
        iat: issuedAt,
        exp: issuedAt + 3600,
    };
    const header = {
        alg: "RS256",
        typ: "JWT",
    };
    const unsignedToken = `${encodeJsonBase64Url(header)}.${encodeJsonBase64Url(payload)}`;
    const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        privateKey,
        new TextEncoder().encode(unsignedToken)
    );
    const jwt = `${unsignedToken}.${encodeBase64Url(signature)}`;

    const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: {
            "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: jwt,
        }),
    });

    if (!tokenResponse.ok) {
        const body = await tokenResponse.text().catch(() => "");
        throw new Error(`Failed to obtain Google access token: ${tokenResponse.status} ${body}`);
    }

    const tokenData = await tokenResponse.json();
    cachedGoogleAccessToken = tokenData.access_token;
    cachedGoogleAccessTokenExpiresAt = Date.now() + Number(tokenData.expires_in || 0) * 1000;
    return cachedGoogleAccessToken;
}

async function fetchSheet(env, range) {
    const { spreadsheetId } = getConfig(env);
    const accessToken = await getGoogleAccessToken(env);
    const response = await fetch(
        `${GOOGLE_SHEETS_BASE_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}`,
        {
            headers: {
                authorization: `Bearer ${accessToken}`,
            },
        }
    );

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`Failed to fetch sheet: ${response.status} ${body}`);
    }

    return { data: await response.json() };

}

async function updateSheetValue(env, cell, value) {
    const { spreadsheetId, sheetName } = getConfig(env);
    const accessToken = await getGoogleAccessToken(env);
    const range = `${sheetName}!${cell}`;
    const response = await fetch(
        `${GOOGLE_SHEETS_BASE_URL}/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED&includeValuesInResponse=true`,
        {
            method: "PUT",
            headers: {
                authorization: `Bearer ${accessToken}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                range,
                majorDimension: "ROWS",
                values: [[value]],
            }),
        }
    );

    const body = await response.text().catch(() => "");
    if (!response.ok) {
        throw new Error(`Failed to update sheet: ${response.status} ${body}`);
    }

    // console.log("Sheet update response:", response.status, body);
}

export default {
    async fetch(request, env, ctx) {
        try {
            const url = new URL(request.url);

            if (request.method === "GET" && url.pathname === "/") {
                return new Response("Expense Tracker Running", {
                    headers: { "content-type": "text/plain; charset=utf-8" },
                });
            }

            if (request.method !== "POST" || url.pathname !== "/webhook") {
                return new Response("Not found", { status: 404 });
            }

            const payload = await request.json().catch(() => null);
            const message = payload && payload.message ? payload.message : null;
            const chatId = message && message.chat ? message.chat.id : null;
            const text = message && typeof message.text === "string" ? message.text : "";

            if (!chatId || String(chatId) !== String(env.OWNER_CHAT_ID)) {
                return Response.json({ status: "ok" });
            }

            await main(text, env);
            return Response.json({ status: "ok" });
        } catch (err) {
            console.error("Worker request failed:", err);
            return Response.json(
                { status: "error", message: err instanceof Error ? err.message : String(err) },
                { status: 500 }
            );
        }
    },
};

async function sendMessage(env, text) {
    const { telegramToken, ownerChatId } = getConfig(env);
    const url = `https://api.telegram.org/bot${telegramToken}/sendMessage`;
    const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: ownerChatId, text }),
    });

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        console.error("sendMessage failed", response.status, body);
        return false;
    }

    return true;
}

async function get_sheet(env) {
    try {
        const { sheetName } = getConfig(env);
        return await fetchSheet(env, `${sheetName}!A1:Z1000`);
    } catch (err) {
        console.error(
            "Error fetching sheet. Ensure the Sheets API is enabled, the service account has access to the spreadsheet (share the sheet with the service account email), and credentials are correct."
        );
        console.error("Detailed error:", err && err.message ? err.message : err);
        throw err;
    }
}

async function getHeaders(env) {
    const res = await get_sheet(env);
    const values = res && res.data && res.data.values ? res.data.values : [];
    return values[0] || [];
}

function getCurrentMonth() {
    const now = new Date();
    const month = now.toLocaleString("en-us", {
        month: "long",
    });
    const year = String(now.getFullYear()).slice(-2);
    return `${month} '${year}`;
}

function parseCommand(text) {
    return text.trim().toLowerCase().split(/\s+/);
}

function normalizeCategory(cat) {
    if (!cat) return cat;
    const key = cat.trim().toLowerCase();
        const map = {
        life: "Lifestyle",
        lifestyle: "Lifestyle",
        lifestyle: "Lifestyle",
        shopping: "Lifestyle",

        investment: "Investments",
        invest: "Investments",
        investments: "Investments",
        mf: "Investments",
        sip: "Investments",
        stock: "Investments",
        stocks: "Investments",

        misc: "Miscellaneous",
        miscellaneous: "Miscellaneous",

        emi: "EMI",
        loan: "EMI",

        bill: "Bills",
        bills: "Bills",
        subscription: "Bills",
        subscriptions: "Bills",
        sub: "Bills",
        wifi: "Bills",
        recharge: "Bills",
        netflix: "Bills",

        food: "Food",
        home: "Home",
        living: "Living",
        rent: "Living",
        pg: "Living",
        travel: "Travel",
        wellness: "Wellness",
    };

    return map[key] || cat;
}

function columnLetter(index) {
    let temp = "";
    let letter = "";

    while (index >= 0) {
        temp = String.fromCharCode((index % 26) + 65);
        letter = temp + letter;
        index = Math.floor(index / 26) - 1;
    }

    return letter;
}

async function addExpense(env, currentMonth, category, amount) {
    try {
        const res = await get_sheet(env);
        const values = res && res.data && res.data.values ? res.data.values : [];

        if (!values.length) {
            console.error("No data returned from sheet.");
            return false;
        }

        const rowIndex = values.findIndex((row) => row[0] === currentMonth);
        if (rowIndex === -1) {
            console.error("Month not found:", currentMonth);
            return false;
        }

        const headers = values[0];
        const columnIndex = headers.findIndex(
            (h) => h && h.toLowerCase() === (category || "").toLowerCase()
        );
        if (columnIndex === -1) {
            console.error("Category not found in headers:", category);
            return false;
        }

        const curr = Number(values[rowIndex][columnIndex] || 0);
        const newCurr = curr + amount;
        const cell = `${columnLetter(columnIndex)}${rowIndex + 1}`;
        await updateSheetValue(env, cell, newCurr);
        return true;
    } catch (err) {
        console.error("Error in addExpense:", err);
        return false;
    }
}

async function subtractExpense(env, currentMonth, category, amount) {
    try {
        const res = await get_sheet(env);
        const values = res && res.data && res.data.values ? res.data.values : [];

        if (!values.length) {
            console.error("No data returned from sheet.");
            return false;
        }

        const rowIndex = values.findIndex((row) => row[0] === currentMonth);
        if (rowIndex === -1) {
            console.error("Month not found:", currentMonth);
            return false;
        }

        const headers = values[0];
        const columnIndex = headers.findIndex(
            (h) => h && h.toLowerCase() === (category || "").toLowerCase()
        );
        if (columnIndex === -1) {
            console.error("Category not found in headers:", category);
            return false;
        }

        const curr = Number(values[rowIndex][columnIndex] || 0);
        const newCurr = curr - amount;
        const cell = `${columnLetter(columnIndex)}${rowIndex + 1}`;
        await updateSheetValue(env, cell, newCurr);
        return true;
    } catch (err) {
        console.error("Error in subtractExpense:", err);
        return false;
    }
}

async function getSummary(env, currentMonth) {
    try {
        const res = await get_sheet(env);
        const values = res && res.data && res.data.values ? res.data.values : [];

        if (!values.length) {
            console.error("No data returned from sheet.");
            return "No data returned from sheet.";
        }

        const rowIndex = values.findIndex((row) => row[0] === currentMonth);
        if (rowIndex === -1) {
            console.error("Month not found:", currentMonth);
            return `Month not found: ${currentMonth}`;
        }

        const headers = values[0];
        const lines = [];
        for (let i = 1; i < headers.length; i++) {
            const name = headers[i] || `Col${i}`;
            const val = values[rowIndex][i] || 0;
            lines.push(`${name} : ${val}`);
        }

        return lines.join("\n");
    } catch (err) {
        console.error("Error in getSummary:", err);
        return "Unable to fetch summary.";
    }
}

async function main(text, env) {
    const parts = parseCommand(text || "");
    const currentMonth = getCurrentMonth();
    if (!parts || parts.length === 0) return;

    if (parts[0] === "summary" || parts[0] === "sum") {
        const summary = await getSummary(env, currentMonth);
        if (summary) await sendMessage(env, `Summary for ${currentMonth}:\n${summary}`);
        return;
    }

    if (parts[0] === "subtract" || parts[0] === "sub" || parts[0] === "minus") {
        if (parts.length < 3) {
            await sendMessage(env, "Usage: subtract <category> <amount>");
            return;
        }

        let category = normalizeCategory(parts[1]);
        const amount = Number(parts[2]);
        if (Number.isNaN(amount)) {
            await sendMessage(env, "Amount must be a number");
            return;
        }
        if (amount <= 0) {
            await sendMessage(env, "Amount must be greater than zero");
            return;
        }

        const headers = await getHeaders(env);
        const found = headers.find((h) => h && h.toLowerCase() === (category || "").toLowerCase());
        if (!found) {
            const available = headers.slice(1).filter(Boolean).join(", ");
            await sendMessage(env, `Category not found: ${category}. Available: ${available}`);
            return;
        }

        const ok = await subtractExpense(env, currentMonth, category, amount);
        if (ok) await sendMessage(env, `Subtracted ${amount} from ${category} for ${currentMonth}`);
        else await sendMessage(env, `Failed to subtract: category ${category} or month not found.`);
        return;
    }

    if (parts[0] === "add" || parts[0] === "plus") {
        if (parts.length < 3) {
            await sendMessage(env, "Usage: add <category> <amount>");
            return;
        }

        let category = normalizeCategory(parts[1]);
        const amount = Number(parts[2]);
        if (Number.isNaN(amount)) {
            await sendMessage(env, "Amount must be a number");
            return;
        }
        if (amount <= 0) {
            await sendMessage(env, "Amount must be greater than zero");
            return;
        }

        const headers = await getHeaders(env);
        const found = headers.find((h) => h && h.toLowerCase() === (category || "").toLowerCase());
        if (!found) {
            const available = headers.slice(1).filter(Boolean).join(", ");
            await sendMessage(env, `Category not found: ${category}. Available: ${available}`);
            return;
        }

        const ok = await addExpense(env, currentMonth, category, amount);
        if (ok) await sendMessage(env, `Added ${amount} to ${category} for ${currentMonth}`);
        else await sendMessage(env, `Failed to add: category ${category} or month not found.`);
        return;
    }

    if (parts.length === 2) {
        let category = normalizeCategory(parts[0]);
        const amount = Number(parts[1]);
        if (!Number.isNaN(amount)) {
            if (amount <= 0) {
                await sendMessage(env, "Amount must be greater than zero");
                return;
            }

            const headers = await getHeaders(env);
            const found = headers.find((h) => h && h.toLowerCase() === (category || "").toLowerCase());
            if (!found) {
                const available = headers.slice(1).filter(Boolean).join(", ");
                await sendMessage(env, `Category not found: ${category}. Available: ${available}`);
                return;
            }

            const ok = await addExpense(env, currentMonth, category, amount);
            if (ok) await sendMessage(env, `Added ${amount} to ${category} for ${currentMonth}`);
            else await sendMessage(env, `Failed to add: category ${category} or month not found.`);
            return;
        }
    }

    await sendMessage(
        env,
        "Commands:\n<category> <amount> - add\nsubtract <category> <amount> - subtract\nsummary - show month summary"
    );
}
