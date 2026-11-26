const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');

const serviceAccountPath = path.join(__dirname, 'firebase-adminsdk.json');
const serviceAccount = require(serviceAccountPath);

admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();
const LIST_CONCURRENCY = 32;

/**
 * 併發執行非同步工作池（限制最大併發數以加速子集合掃描同時避免 RPC 過載）
 */
async function mapWithConcurrency(items, concurrency, fn) {
    const results = new Array(items.length);
    let nextIndex = 0;

    async function worker() {
        while (nextIndex < items.length) {
            const idx = nextIndex++;
            results[idx] = await fn(items[idx], idx);
        }
    }

    const workers = [];
    const workerCount = Math.min(concurrency, Math.max(1, items.length));
    for (let i = 0; i < workerCount; i++) {
        workers.push(worker());
    }
    await Promise.all(workers);
    return results;
}

/**
 * 遞迴匯出指定集合及其所有文件下的全部子集合（支援任意深度，如 elections -> items -> rounds）
 */
async function exportCollection(collectionRef, stats) {
    const snapshot = await collectionRef.get();
    const docs = snapshot.docs;
    const entries = await mapWithConcurrency(docs, LIST_CONCURRENCY, async (docSnap) => {
        stats.totalDocs++;
        const subColls = await docSnap.ref.listCollections();
        const subCollections = {};

        if (subColls.length > 0) {
            const subResults = await Promise.all(
                subColls.map(async (subCollRef) => {
                    stats.subCollections.add(subCollRef.id);
                    const subData = await exportCollection(subCollRef, stats);
                    return [subCollRef.id, subData];
                })
            );
            for (const [subId, subData] of subResults) {
                subCollections[subId] = subData;
            }
        }

        return [docSnap.id, {
            _data: docSnap.data(),
            _subCollections: subCollections
        }];
    });

    const data = {};
    for (const [docId, payload] of entries) {
        data[docId] = payload;
    }
    return data;
}

/**
 * 將單一 root 集合以串流寫入 JSON，避免資料量龐大時超出 V8 字串長度上限
 */
function writePrettyRootCollection(fd, collId, collData, isLastCollection) {
    const docEntries = Object.entries(collData);
    fs.writeSync(fd, `  ${JSON.stringify(collId)}: {\n`);

    docEntries.forEach(([docId, docPayload], idx) => {
        const serialized = JSON.stringify(docPayload, null, 2);
        const indented = serialized.split('\n').map(line => `    ${line}`).join('\n');
        const comma = idx < docEntries.length - 1 ? ',' : '';
        fs.writeSync(fd, `    ${JSON.stringify(docId)}: ${indented.trimStart()}${comma}\n`);
    });

    const trailingComma = isLastCollection ? '' : ',';
    fs.writeSync(fd, `  }${trailingComma}\n`);
}

async function backupFirestore() {
    console.log('Starting full recursive Firestore backup (concurrent scan)...');
    const outputPath = path.resolve(__dirname, '..', 'firestore_backup.json');
    const tempPath = `${outputPath}.tmp`;
    const stats = {
        rootCollections: {},
        subCollections: new Set(),
        totalDocs: 0
    };

    try {
        const rootCollections = await db.listCollections();
        const fd = fs.openSync(tempPath, 'w');

        try {
            fs.writeSync(fd, '{\n');
            for (let i = 0; i < rootCollections.length; i++) {
                const coll = rootCollections[i];
                console.log(`Exporting collection (recursive): ${coll.id}`);
                const beforeDocs = stats.totalDocs;
                const collData = await exportCollection(coll, stats);
                const rootDocCount = Object.keys(collData).length;
                const nestedDocCount = (stats.totalDocs - beforeDocs) - rootDocCount;
                stats.rootCollections[coll.id] = { rootDocs: rootDocCount, nestedDocs: nestedDocCount };
                console.log(`  -> ${coll.id}: ${rootDocCount} root docs, ${nestedDocCount} subcollection docs`);

                writePrettyRootCollection(fd, coll.id, collData, i === rootCollections.length - 1);
            }
            fs.writeSync(fd, '}\n');
        } finally {
            fs.closeSync(fd);
        }

        fs.renameSync(tempPath, outputPath);
        const fileStats = fs.statSync(outputPath);
        console.log(`✅ Backup successfully saved to ${outputPath}`);
        console.log(`📦 Total documents exported: ${stats.totalDocs} (${(fileStats.size / (1024 * 1024)).toFixed(2)} MB)`);
        console.log(`📁 Subcollections discovered: ${Array.from(stats.subCollections).sort().join(', ') || '(none)'}`);
    } catch (error) {
        if (fs.existsSync(tempPath)) {
            try { fs.unlinkSync(tempPath); } catch (_) {}
        }
        console.error('❌ Error during backup:', error);
        process.exitCode = 1;
    }
}

backupFirestore();
