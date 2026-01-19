const { Client, Intents, Partials } = require('discord.js-selfbot-v13');
const { token, serverId, channelId, maxMessages, outputFile, batchSize: configBatchSize } = require('./config.json');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');
// directory where per-channel CSVs and logs will be stored
const outputDir = path.resolve(__dirname, 'exports');

const client = new Client({
    intents: [
        Intents.FLAGS.GUILDS,
        Intents.FLAGS.GUILD_MESSAGES,
        Intents.FLAGS.MESSAGE_CONTENT, // Required to read message text
    ]
});

client.once('ready', async () => {
    console.log(`✅ Logged in as ${client.user.tag}`);

    try {
        // 1. List available servers and let the user choose one interactively
        const guilds = Array.from(client.guilds.cache.values());
        if (!guilds.length) {
            console.log('No guilds available in cache. Ensure the client has joined servers.');
            return;
        }

        console.log('Available servers:');
        guilds.forEach((g, i) => console.log(`${i}) ${g.name} (${g.id})`));

        // Interactive prompt using readline (works in most terminals)
        const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
        const question = q => new Promise(res => rl.question(q, ans => res(ans)));
        const selection = await question('Select server by number (or q to quit): ');
        if (String(selection).trim().toLowerCase() === 'q') {
            rl.close();
            return console.log('Aborted by user.');
        }

        const idx = Number(selection);
        if (Number.isNaN(idx) || idx < 0 || idx >= guilds.length) {
            rl.close();
            return console.log('Invalid selection. Exiting.');
        }

        const guild = guilds[idx];
        console.log(`Selected server: ${guild.name} (${guild.id})`);
        rl.close();

        // we'll scan all text channels in this guild below

        // determine how many messages to fetch (configurable)
        const fetchLimit = Math.max(1, Number(maxMessages) || 50);
        const batchSize = Math.max(1, Number(configBatchSize) || 50);

        // Helper: small delay to be polite and avoid hammering rate limits
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));

        // Ensure output directory exists
        if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

        // Track global processed count across channels and inaccessible channels
        let processedCount = 0;
        const inaccessibleChannels = [];

        // Utility: sanitize names for filenames
        const sanitize = s => String(s).replace(/[^a-z0-9-_\.]/gi, '_').slice(0, 60);

        // Paginated fetch to collect messages and process each batch immediately
        async function fetchMessagesPaginated(channel, limit, onBatch) {
            let before = null;
            const cap = 100000000000000; // safety cap to avoid runaway fetches
            const target = Math.min(limit, cap);

            while (processedCount < target) {
                const toFetch = Math.min(100, target - processedCount);
                const opts = { limit: toFetch };
                if (before) opts.before = before;

                let batch = null;
                let attempts = 0;
                let sawMissingAccess = false;

                while (attempts < 5) {
                    try {
                        batch = await channel.messages.fetch(opts);
                        break;
                    } catch (err) {
                        attempts++;
                        const msg = err && (err.message || err);
                        if (msg && String(msg).includes('Missing Access')) {
                            sawMissingAccess = true;
                            break;
                        }
                        console.error('Error fetching batch, retrying after delay:', msg);
                        await sleep(1000);
                    }
                }

                if (sawMissingAccess) {
                    console.log(`No access to channel ${channel.name || channel.id} — logging and skipping.`);
                    inaccessibleChannels.push({ guildId: channel.guildId || channel.guild?.id || 'unknown', guildName: channel.guild?.name || 'unknown', channelId: channel.id, channelName: channel.name || 'unknown', reason: 'Missing Access' });
                    return; // skip this channel
                }

                if (!batch || batch.size === 0) break;

                const arr = Array.from(batch.values());
                await onBatch(arr);

                // Set 'before' to the last message id fetched for the next page
                before = batch.last().id;

                // If we got fewer than requested, we've reached the end
                if (batch.size < toFetch) break;

                // Be polite: small delay between requests
                await sleep(500);
            }
        }
        // Escaper for CSV values used for logs
        const escGlobal = s => `"${String(s).replace(/"/g, '""')}"`;

        // 3. Decide which channels to scan (all or specific selection)
        let channels;
        try {
            channels = await guild.channels.fetch();
        } catch (err) {
            console.error('Failed to fetch channels for guild:', err.message || err);
            channels = guild.channels.cache;
        }

        // Ask the user whether to scan all channels or specific ones
        const rl2 = require('readline').createInterface({ input: process.stdin, output: process.stdout });
        const ask = q => new Promise(res => rl2.question(q, ans => res(ans)));
        const scanAllAns = (await ask('Scan all text channels in this server? (y/n, default y): ')).trim().toLowerCase();

        let channelList = [];
        const allChannels = Array.from(channels.values()).filter(ch => ch && ch.isText && ch.isText());

        if (scanAllAns === '' || scanAllAns === 'y' || scanAllAns === 'yes') {
            // Optionally allow excluding some channels when scanning all
            const excludeAns = (await ask('Exclude some channels from the full scan? (y/n, default n): ')).trim().toLowerCase();
            let excludeSet = new Set();
            if (excludeAns === 'y' || excludeAns === 'yes') {
                const rawEx = await ask('Enter channel IDs or names to exclude, separated by commas (e.g. 1234,#bot-logs): ');
                const partsEx = rawEx.split(',').map(s => s.trim()).filter(Boolean);
                for (const p of partsEx) {
                    let ex = null;
                    ex = channels.get ? channels.get(p) : null;
                    if (!ex && channels.find) ex = channels.find(c => c.id === p);
                    if (!ex) {
                        const name = p.startsWith('#') ? p.slice(1) : p;
                        ex = Array.from(channels.values()).find(c => String(c.name) === name);
                    }
                    if (!ex) {
                        try { ex = await guild.channels.fetch(p); } catch (e) {}
                    }
                    if (ex) excludeSet.add(ex.id);
                }
            }
            channelList = allChannels.filter(c => !excludeSet.has(c.id));
            console.log(`Found ${allChannels.length} text channel(s) in ${guild.name}. Scanning ${channelList.length} after exclusions.`);
            try { rl2.close(); } catch (e) {}
        } else {
            const raw = await ask('Enter channel IDs or names separated by commas (e.g. 123456789012345678,#general): ');
            const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
            for (const p of parts) {
                let ch = null;
                ch = channels.get ? channels.get(p) : null;
                if (!ch && channels.find) ch = channels.find(c => c.id === p);
                if (!ch) {
                    const name = p.startsWith('#') ? p.slice(1) : p;
                    ch = Array.from(channels.values()).find(c => String(c.name) === name);
                }
                if (!ch) {
                    try { ch = await guild.channels.fetch(p); } catch (e) {}
                }
                if (ch && ch.isText && ch.isText()) channelList.push(ch);
            }
            try { rl2.close(); } catch (e) {}
            console.log(`Selected ${channelList.length} channel(s) to scan.`);
        }

        for (const ch of channelList) {
            if (processedCount >= fetchLimit) break;

            console.log(`Scanning channel: #${ch.name} (${ch.id})...`);

            // per-channel CSV path
            const channelCsv = path.join(outputDir, `${sanitize(guild.name)}_${sanitize(ch.name)}_${ch.id}.csv`);
            if (!fs.existsSync(channelCsv)) fs.writeFileSync(channelCsv, 'id,author,timestamp,preview\n', { encoding: 'utf8' });

            // load existing ids for this channel file
            const existingIds = new Set();
            try {
                const raw = fs.readFileSync(channelCsv, 'utf8');
                raw.split('\n').forEach(line => {
                    const cols = line.split(',');
                    const id = cols[0] && cols[0].replace(/^"|"$/g, '');
                    if (id && id !== 'id') existingIds.add(id);
                });
            } catch (e) {
                // ignore read errors, file was just created
            }

            let rowsToAppend = [];
            const esc = s => `"${String(s).replace(/"/g, '""') }"`;

            async function flushRows() {
                if (rowsToAppend.length) {
                    fs.appendFileSync(channelCsv, rowsToAppend.join('\n') + '\n', { encoding: 'utf8' });
                    console.log(`Saved ${rowsToAppend.length} new message(s) to ${channelCsv}`);
                    rowsToAppend = [];
                }
            }

            async function processBatch(batch) {
                for (const msg of batch) {
                    if (processedCount >= fetchLimit) break;

                    const authorTag = msg.author ? msg.author.tag : 'Unknown';

                    let preview = msg.content && msg.content.length ? msg.content : null;

                    // Prefer embed description/title when there's no plain content
                    if (!preview && msg.embeds && msg.embeds.length) {
                        const e = msg.embeds[0];
                        preview = e.description || e.title || (e.fields && e.fields.map(f => `${f.name}: ${f.value}`).join(' | '));
                    }

                    // Show attachment names/URLs if nothing else
                    if (!preview && msg.attachments && msg.attachments.size) {
                        preview = `Attachment(s): ${Array.from(msg.attachments.values()).map(a => a.name || a.url).join(', ')}`;
                    }

                    preview = preview ? preview.substring(0, 120) : '(no text)';

                    const timeISO = msg.createdAt ? msg.createdAt.toISOString() : (msg.createdTimestamp ? new Date(msg.createdTimestamp).toISOString() : 'unknown');

                    // Skip duplicates by message ID
                    if (existingIds.has(msg.id)) continue;
                    existingIds.add(msg.id);

                    const row = [esc(msg.id), esc(authorTag), esc(timeISO), esc(preview)].join(',');
                    rowsToAppend.push(row);

                    processedCount++;

                    console.log(`[${authorTag}] [${new Date(timeISO).toLocaleString()}] #${ch.name}: ${preview}...`);

                    if (rowsToAppend.length >= batchSize) {
                        await flushRows();
                    }
                }
            }

            try {
                const remaining = Math.max(0, fetchLimit - processedCount);
                await fetchMessagesPaginated(ch, remaining, processBatch);
                await flushRows();
            } catch (err) {
                console.error(`Error scanning channel ${ch.name}:`, err.message || err);
            }

            // small pause between channels to be polite
            await sleep(300);
        }

        // Write inaccessible channels report if any
        if (inaccessibleChannels.length) {
            const inacPath = path.join(outputDir, 'inaccessible_channels.csv');
            if (!fs.existsSync(inacPath)) fs.writeFileSync(inacPath, 'guildId,guildName,channelId,channelName,reason\n', { encoding: 'utf8' });
            const lines = inaccessibleChannels.map(e => [escGlobal(e.guildId), escGlobal(e.guildName), escGlobal(e.channelId), escGlobal(e.channelName), escGlobal(e.reason)].join(','));
            fs.appendFileSync(inacPath, lines.join('\n') + '\n', { encoding: 'utf8' });
            console.log(`Wrote ${inaccessibleChannels.length} inaccessible channel(s) to ${inacPath}`);
        }

        console.log(`--- Processing complete: ${processedCount} messages processed ---`);
    } catch (error) {
        console.error("Error fetching messages:", error);
    }
});

client.login(token);