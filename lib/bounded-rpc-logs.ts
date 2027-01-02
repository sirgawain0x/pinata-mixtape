// Inclusive ranges: [fromBlock, toBlock]. Leave room under Alchemy's
// 10,000-block PAYG limit (effective 2027-02-01).
export const LOG_CHUNK_BLOCKS = BigInt(8000);
export const MAX_LOG_SCAN_BLOCKS = BigInt(50_001);
const SCAN_BUDGET_MS = 15_000;

type PositionedLog = {
  blockNumber: bigint | null;
  transactionHash: string | null;
  logIndex: number | null;
};

/** Read a small recent window only. Never return a partially scanned range. */
export async function readBoundedLogs<T extends PositionedLog>(
  fromBlock: bigint,
  toBlock: bigint,
  read: (range: { fromBlock: bigint; toBlock: bigint }) => Promise<readonly T[]>,
  budgetMs = SCAN_BUDGET_MS,
): Promise<T[]> {
  if (fromBlock > toBlock) return [];
  if (fromBlock < BigInt(0) || toBlock - fromBlock + BigInt(1) > MAX_LOG_SCAN_BLOCKS) {
    throw new Error("RPC log scan exceeds bounded recent-history window");
  }
  const deadline = Date.now() + budgetMs;
  const unique = new Map<string, T>();
  for (let from = fromBlock; from <= toBlock; from += LOG_CHUNK_BLOCKS) {
    const end = from + LOG_CHUNK_BLOCKS - BigInt(1);
    const range = { fromBlock: from, toBlock: end < toBlock ? end : toBlock };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error("RPC log scan timed out");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        read(range),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("RPC log scan timed out")), remainingMs);
        }),
      ]);
      for (const log of result) {
        if (log.blockNumber === null || log.blockNumber < range.fromBlock ||
            log.blockNumber > range.toBlock || log.logIndex === null || !log.transactionHash) {
          throw new Error("RPC returned an invalid log position");
        }
        unique.set(log.transactionHash.toLowerCase() + ":" + log.logIndex, log);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return [...unique.values()].sort((a, b) => {
    if (a.blockNumber! !== b.blockNumber!) return a.blockNumber! < b.blockNumber! ? -1 : 1;
    return a.logIndex! - b.logIndex!;
  });
}
