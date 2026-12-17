/**
 * reflector-price-source.test.ts
 *
 * Unit tests for ReflectorPriceSource with a fully mocked rpc.Server.
 *
 * Tests do NOT make network calls. The rpc.Server is replaced with a Jest mock
 * whose simulateTransaction returns pre-built xdr.ScVal objects.
 *
 * Coverage:
 *   1. XLM price: decimals()=14, lastprice()=bigint → returns correct USD price
 *   2. USDC short-circuit: always returns 1.0, never calls simulateTransaction
 *   3. RPC error from simulateTransaction is propagated as a thrown Error
 *   4. Stale price (timestamp older than maxPriceAgeMs) throws an error
 *   5. null lastprice (oracle has no record) throws an error
 */

import { rpc as SorobanRpc, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { ReflectorPriceSource } from '../reflector-price-source';

// ─── Helpers to build xdr.ScVal objects ──────────────────────────────────────

function makeScU32(value: number): xdr.ScVal {
  return xdr.ScVal.scvU32(value);
}

function makeScVoid(): xdr.ScVal {
  return xdr.ScVal.scvVoid();
}

/** Build a PriceData ScVal as a struct map { price: i128, timestamp: u64 }. */
function makePriceDataScVal(price: bigint, timestamp: bigint): xdr.ScVal {
  // Reflector PriceData is a Soroban struct, decoded as a map by scValToNative.
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('price'),
      val: nativeToScVal(price, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('timestamp'),
      val: nativeToScVal(timestamp, { type: 'u64' }),
    }),
  ]);
}

/** Build a successful simulation response with a given retval. */
function makeSimSuccess(retval: xdr.ScVal): SorobanRpc.Api.SimulateTransactionResponse {
  return {
    id: '1',
    latestLedger: 100,
    transactionData: { toXDR: () => Buffer.alloc(0) },
    minResourceFee: '200',
    cost: { cpuInsns: '0', memBytes: '0' },
    result: { retval, auth: [] },
    events: [],
  } as unknown as SorobanRpc.Api.SimulateTransactionResponse;
}

/** Build a failed simulation response. */
function makeSimError(error: string): SorobanRpc.Api.SimulateTransactionResponse {
  return {
    id: '1',
    latestLedger: 100,
    error,
  } as unknown as SorobanRpc.Api.SimulateTransactionResponse;
}

// ─── Mock rpc.Server ──────────────────────────────────────────────────────────

jest.mock('@stellar/stellar-sdk', () => {
  const actual = jest.requireActual<typeof import('@stellar/stellar-sdk')>('@stellar/stellar-sdk');
  return {
    ...actual,
    rpc: {
      ...actual.rpc,
      Server: jest.fn(),
    },
  };
});

function makeSource(
  simulateImpl: jest.Mock,
  opts: { maxPriceAgeMs?: number } = {},
): ReflectorPriceSource {
  (SorobanRpc.Server as unknown as jest.Mock).mockImplementation(() => ({
    simulateTransaction: simulateImpl,
  }));
  return new ReflectorPriceSource({
    rpcUrl: 'https://soroban-testnet.stellar.org',
    contractId: 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN',
    network: 'testnet',
    ...opts,
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ReflectorPriceSource', () => {
  it('returns correct XLM price from on-chain oracle', async () => {
    // decimals = 14, price = 10_000_000_000_000 (= $0.10 with 14 decimals)
    const decimals = 14;
    const priceI128 = BigInt(10_000_000_000_000); // 0.10 * 10^14
    const nowSeconds = BigInt(Math.floor(Date.now() / 1000));

    const simulateMock = jest.fn()
      .mockResolvedValueOnce(makeSimSuccess(makeScU32(decimals)))            // decimals()
      .mockResolvedValueOnce(makeSimSuccess(makePriceDataScVal(priceI128, nowSeconds))); // lastprice()

    const source = makeSource(simulateMock);
    const price = await source.getUsdPrice('XLM');

    expect(price).toBeCloseTo(0.10, 10);
    expect(simulateMock).toHaveBeenCalledTimes(2);
  });

  it('short-circuits USDC at $1.00 without calling simulateTransaction', async () => {
    const simulateMock = jest.fn();
    const source = makeSource(simulateMock);

    const price = await source.getUsdPrice('USDC');

    expect(price).toBe(1.0);
    expect(simulateMock).not.toHaveBeenCalled();
  });

  it('propagates RPC error from simulateTransaction', async () => {
    const simulateMock = jest.fn().mockRejectedValue(new Error('connection refused'));
    const source = makeSource(simulateMock);

    await expect(source.getUsdPrice('XLM')).rejects.toThrow('connection refused');
  });

  it('throws when price record is stale', async () => {
    const decimals = 14;
    // Timestamp 20 minutes ago — older than default maxPriceAgeMs (10 min)
    const staleTimestamp = BigInt(Math.floor((Date.now() - 20 * 60 * 1000) / 1000));
    const priceI128 = BigInt(10_000_000_000_000);

    const simulateMock = jest.fn()
      .mockResolvedValueOnce(makeSimSuccess(makeScU32(decimals)))
      .mockResolvedValueOnce(makeSimSuccess(makePriceDataScVal(priceI128, staleTimestamp)));

    const source = makeSource(simulateMock);

    await expect(source.getUsdPrice('XLM')).rejects.toThrow(/stale/i);
  });

  it('throws when oracle returns no price record (null lastprice)', async () => {
    const decimals = 14;

    const simulateMock = jest.fn()
      .mockResolvedValueOnce(makeSimSuccess(makeScU32(decimals)))
      .mockResolvedValueOnce(makeSimSuccess(makeScVoid())); // None → scvVoid

    const source = makeSource(simulateMock);

    await expect(source.getUsdPrice('XLM')).rejects.toThrow(/no price/i);
  });

  it('throws when simulation returns an error response', async () => {
    const simulateMock = jest.fn()
      .mockResolvedValueOnce(makeSimError('HostError: Error(Contract, #2)'));

    const source = makeSource(simulateMock);

    await expect(source.getUsdPrice('XLM')).rejects.toThrow(/simulation failed/i);
  });

  it('name property identifies the source', () => {
    const simulateMock = jest.fn();
    const source = makeSource(simulateMock);
    expect(source.name).toBe('Reflector (on-chain oracle)');
  });
});
