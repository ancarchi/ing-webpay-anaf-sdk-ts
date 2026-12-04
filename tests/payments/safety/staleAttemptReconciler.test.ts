/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */

import type {
  ProviderSessionControl,
  ProviderSessionState,
  SessionRecord,
} from "../../../src/modules/payments/safety/session-types";
import {
  reconcileStaleAttempts,
  type StaleAttemptAlert,
  type StaleAttemptStore,
} from "../../../src/modules/payments/safety/staleAttemptReconciler";
import type { ProviderId } from "../../../src/modules/payments/safety/session-types";

const NOW = new Date("2026-11-21T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

function attempt(
  id: string,
  provider: ProviderId,
  ageMs: number,
  status: SessionRecord["status"] = "awaiting_payment",
): SessionRecord {
  return {
    attemptId: id,
    orderId: `order_${id}`,
    status,
    provider,
    attemptRef: `ref_${id}`,
    providerOrderId: `ext_SECRET_${id}`,
    checkoutUrl: `https://pay.example.test/c/SECRET_${id}`,
    createdAt: ago(ageMs),
  };
}

type Fakes = {
  readonly store: StaleAttemptStore;
  readonly releases: Array<[string, string]>;
  readonly escalations: Array<[string, string]>;
  readonly alerts: StaleAttemptAlert[];
  readonly deps: (
    control: Partial<Record<ProviderId, ProviderSessionControl>>,
    extra?: Partial<Parameters<typeof reconcileStaleAttempts>[0]>,
  ) => Parameters<typeof reconcileStaleAttempts>[0];
};

function fakes(
  rows: SessionRecord[],
  opts: { releaseResult?: boolean; escalateResult?: boolean } = {},
): Fakes {
  const releases: Array<[string, string]> = [];
  const escalations: Array<[string, string]> = [];
  const alerts: StaleAttemptAlert[] = [];
  const store: StaleAttemptStore = {
    listStale: async ({ olderThan, limit }) =>
      rows.filter((r) => r.createdAt < olderThan).slice(0, limit),
    release: async (id, expected) => {
      releases.push([id, expected]);
      return opts.releaseResult ?? true;
    },
    escalate: async (id, reason) => {
      escalations.push([id, reason]);
      return opts.escalateResult ?? true;
    },
  };
  return {
    store,
    releases,
    escalations,
    alerts,
    deps: (control, extra = {}) => ({
      store,
      control,
      now: () => NOW,
      alert: async (e) => {
        alerts.push(e);
      },
      ...extra,
    }),
  };
}

function ctl(
  state: ProviderSessionState | Error,
  cancel?: ProviderSessionControl["cancel"],
): ProviderSessionControl {
  return {
    replayableCreate: false,
    readState: async () => {
      if (state instanceof Error) throw state;
      return state;
    },
    ...(cancel ? { cancel } : {}),
  };
}

describe("reconcileStaleAttempts", () => {
  it("elibereaza doar cand procesatorul declara sesiunea inchisa", async () => {
    const f = fakes([attempt("a1", "stripe", 2 * HOUR)]);
    const s = await reconcileStaleAttempts(f.deps({ stripe: ctl("closed") }));
    expect(f.releases).toEqual([["a1", "awaiting_payment"]]);
    expect(f.escalations).toEqual([]);
    expect(f.alerts).toEqual([]);
    expect(s).toMatchObject({ examined: 1, released: 1, escalated: 0 });
  });

  it("transmite statusul curent (processing) ca asteptat la release", async () => {
    const f = fakes([attempt("a1", "stripe", 2 * HOUR, "processing")]);
    await reconcileStaleAttempts(f.deps({ stripe: ctl("closed") }));
    expect(f.releases).toEqual([["a1", "processing"]]);
  });

  it("payable + cancel confirmat (cancelled / already_closed) => release", async () => {
    for (const outcome of ["cancelled", "already_closed"] as const) {
      const f = fakes([attempt("a1", "stripe", 2 * HOUR)]);
      await reconcileStaleAttempts(
        f.deps({ stripe: {replayableCreate:false,readState:jest.fn<Promise<ProviderSessionState>,[SessionRecord]>().mockResolvedValueOnce("payable").mockResolvedValueOnce("closed"),cancel:async()=>outcome} }),
      );
      expect(f.releases).toHaveLength(1);
    }
  });

  it("nu atinge incercarile mai tinere decat checkAfterMs", async () => {
    const f = fakes([attempt("a1", "stripe", 10 * MIN)]);
    let reads = 0;
    const control = ctl("closed");
    const s = await reconcileStaleAttempts(
      f.deps({
        stripe: {
          ...control,
          readState: async (x) => {
            reads += 1;
            return control.readState(x);
          },
        },
      }),
    );
    expect(reads).toBe(0);
    expect(f.releases).toEqual([]);
    expect(s.examined).toBe(0);
  });

  it("ADVERSARIAL: nicio eliberare pe baza varstei locale: payable fara cancel (ING) si varsta mare => escalate, NU release", async () => {
    const f = fakes([attempt("a1", "ing_webpay", 90 * HOUR)]);
    const s = await reconcileStaleAttempts(
      f.deps({ ing_webpay: ctl("payable") }),
    );
    expect(f.releases).toEqual([]);
    expect(f.escalations).toHaveLength(1);
    expect(f.alerts).toHaveLength(1);
    expect(s).toMatchObject({ released: 0, escalated: 1 });
  });

  it("ADVERSARIAL: ING fara cancel sub prag => lasa (reincearca), fara alerta", async () => {
    const f = fakes([attempt("a1", "ing_webpay", 2 * HOUR)]);
    const s = await reconcileStaleAttempts(
      f.deps({ ing_webpay: ctl("payable") }),
    );
    expect(f.releases).toEqual([]);
    expect(f.escalations).toEqual([]);
    expect(f.alerts).toEqual([]);
    expect(s).toMatchObject({ left: 1 });
  });

  it("ADVERSARIAL: control lipsa pentru provider => uncertain, niciodata release", async () => {
    const young = fakes([attempt("a1", "revolut", 2 * HOUR)]);
    await reconcileStaleAttempts(young.deps({}));
    expect(young.releases).toEqual([]);
    expect(young.escalations).toEqual([]);
    const old = fakes([attempt("a1", "revolut", 30 * HOUR)]);
    await reconcileStaleAttempts(old.deps({}));
    expect(old.releases).toEqual([]);
    expect(old.escalations).toHaveLength(1);
  });

  it("ADVERSARIAL: readState care arunca => uncertain: sub prag lasa, peste prag escalate+alert, niciodata release", async () => {
    const boom = new Error("boom https://api.example.test/x?secret=1");
    const young = fakes([attempt("a1", "stripe", 2 * HOUR)]);
    await reconcileStaleAttempts(young.deps({ stripe: ctl(boom) }));
    expect(young.releases).toEqual([]);
    expect(young.escalations).toEqual([]);
    const old = fakes([attempt("a1", "stripe", 25 * HOUR)]);
    await reconcileStaleAttempts(old.deps({ stripe: ctl(boom) }));
    expect(old.releases).toEqual([]);
    expect(old.escalations).toHaveLength(1);
    expect(old.alerts).toHaveLength(1);
  });

  it("ADVERSARIAL: stare unknown => uncertain (sub prag lasa, peste prag escalate)", async () => {
    const young = fakes([attempt("a1", "stripe", 2 * HOUR)]);
    await reconcileStaleAttempts(young.deps({ stripe: ctl("unknown") }));
    expect(young.releases).toEqual([]);
    expect(young.escalations).toEqual([]);
    const old = fakes([attempt("a1", "stripe", 25 * HOUR)]);
    await reconcileStaleAttempts(old.deps({ stripe: ctl("unknown") }));
    expect(old.releases).toEqual([]);
    expect(old.escalations).toHaveLength(1);
  });

  it("in_progress: nu se atinge sub prag, se escaleaza peste prag", async () => {
    const young = fakes([attempt("a1", "stripe", 2 * HOUR)]);
    await reconcileStaleAttempts(young.deps({ stripe: ctl("in_progress") }));
    expect(young.releases).toEqual([]);
    expect(young.escalations).toEqual([]);
    expect(young.alerts).toEqual([]);
    const old = fakes([attempt("a1", "stripe", 25 * HOUR)]);
    await reconcileStaleAttempts(old.deps({ stripe: ctl("in_progress") }));
    expect(old.releases).toEqual([]);
    expect(old.escalations).toHaveLength(1);
    expect(old.alerts[0]).toMatchObject({
      attemptId: "a1",
      provider: "stripe",
    });
  });

  it("ADVERSARIAL: cancel care intoarce in_progress => nu release (sub prag lasa, peste prag escalate)", async () => {
    const young = fakes([attempt("a1", "stripe", 2 * HOUR)]);
    await reconcileStaleAttempts(
      young.deps({ stripe: ctl("payable", async () => "in_progress") }),
    );
    expect(young.releases).toEqual([]);
    expect(young.escalations).toEqual([]);
    const old = fakes([attempt("a1", "stripe", 25 * HOUR)]);
    await reconcileStaleAttempts(
      old.deps({ stripe: ctl("payable", async () => "in_progress") }),
    );
    expect(old.releases).toEqual([]);
    expect(old.escalations).toHaveLength(1);
  });

  it("ADVERSARIAL: cancel care arunca => uncertain, niciodata release", async () => {
    const old = fakes([attempt("a1", "stripe", 25 * HOUR)]);
    await reconcileStaleAttempts(
      old.deps({
        stripe: ctl("payable", async () => {
          throw new Error("net down");
        }),
      }),
    );
    expect(old.releases).toEqual([]);
    expect(old.escalations).toHaveLength(1);
  });

  it("ADVERSARIAL: release refuzat (plata a sosit intre timp) => nu escaleaza, nu alerteaza", async () => {
    const f = fakes([attempt("a1", "stripe", 90 * HOUR)], {
      releaseResult: false,
    });
    const s = await reconcileStaleAttempts(f.deps({ stripe: ctl("closed") }));
    expect(f.releases).toHaveLength(1);
    expect(f.escalations).toEqual([]);
    expect(f.alerts).toEqual([]);
    expect(s).toMatchObject({ released: 0, escalated: 0, raceLost: 1 });
  });

  it("ADVERSARIAL: escalate refuzat (stare schimbata) => fara alerta, contorizat ca cursa", async () => {
    const f = fakes([attempt("a1", "stripe", 90 * HOUR)], {
      escalateResult: false,
    });
    const s = await reconcileStaleAttempts(f.deps({ stripe: ctl("unknown") }));
    expect(f.escalations).toHaveLength(1);
    expect(f.alerts).toEqual([]);
    expect(s).toMatchObject({ escalated: 0, raceLost: 1 });
  });

  it("ADVERSARIAL: procesator in eroare nu blocheaza celelalte incercari", async () => {
    const f = fakes([
      attempt("s1", "stripe", 2 * HOUR),
      attempt("r1", "revolut", 2 * HOUR),
      attempt("s2", "stripe", 2 * HOUR),
    ]);
    const s = await reconcileStaleAttempts(
      f.deps({
        stripe: ctl(new Error("stripe down")),
        revolut: ctl("closed"),
      }),
    );
    expect(f.releases).toEqual([["r1", "awaiting_payment"]]);
    expect(s).toMatchObject({ examined: 3, released: 1, left: 2 });
  });

  it("ADVERSARIAL: eroare din store.release pe o incercare nu opreste restul", async () => {
    const f = fakes([
      attempt("a1", "stripe", 2 * HOUR),
      attempt("a2", "stripe", 2 * HOUR),
    ]);
    const store: StaleAttemptStore = {
      ...f.store,
      release: async (id, expected) => {
        if (id === "a1") throw new Error("db blip");
        return f.store.release(id, expected);
      },
    };
    const s = await reconcileStaleAttempts({
      ...f.deps({ stripe: ctl("closed") }),
      store,
    });
    expect(f.releases).toEqual([["a2", "awaiting_payment"]]);
    expect(s).toMatchObject({ released: 1, errors: 1 });
  });

  it("ADVERSARIAL: alerta nu contine URL / ID extern, doar attemptId, provider, ageMs, reason", async () => {
    const f = fakes([attempt("a1", "ing_webpay", 30 * HOUR)]);
    await reconcileStaleAttempts(
      f.deps({ ing_webpay: ctl(new Error("https://x.test/SECRET_a1")) }),
    );
    expect(f.alerts).toHaveLength(1);
    const alert = f.alerts[0]!;
    expect(Object.keys(alert).sort()).toEqual([
      "ageMs",
      "attemptId",
      "provider",
      "reason",
    ]);
    expect(alert.ageMs).toBe(30 * HOUR);
    const wire = JSON.stringify(alert) + JSON.stringify(f.escalations);
    expect(wire).not.toMatch(/SECRET|https?:|ext_/);
  });

  it("alerta care esueaza nu pierde escaladarea si nu opreste restul; e raportata", async () => {
    const f = fakes([
      attempt("a1", "stripe", 30 * HOUR),
      attempt("a2", "stripe", 30 * HOUR),
    ]);
    const s = await reconcileStaleAttempts(
      f.deps(
        { stripe: ctl("unknown") },
        {
          alert: async () => {
            throw new Error("smtp down");
          },
        },
      ),
    );
    expect(f.escalations).toHaveLength(2);
    expect(s).toMatchObject({ escalated: 2, alertFailures: 2 });
  });

  it("respecta limit si pragurile configurabile; idempotent la rulare repetata fara schimbari", async () => {
    const f = fakes([
      attempt("a1", "stripe", 20 * MIN),
      attempt("a2", "stripe", 20 * MIN),
      attempt("a3", "stripe", 20 * MIN),
    ]);
    const deps = f.deps(
      { stripe: ctl("in_progress") },
      { checkAfterMs: 10 * MIN, manualReviewAfterMs: 15 * MIN, limit: 2 },
    );
    const s = await reconcileStaleAttempts(deps);
    expect(s.examined).toBe(2);
    expect(f.escalations.map(([id]) => id)).toEqual(["a1", "a2"]);
  });

  it("refuza praguri incoerente (manualReviewAfterMs < checkAfterMs)", async () => {
    const f = fakes([]);
    await expect(
      reconcileStaleAttempts(
        f.deps({}, { checkAfterMs: 2 * HOUR, manualReviewAfterMs: HOUR }),
      ),
    ).rejects.toThrow(RangeError);
  });

  it("ignora statusuri neeligibile intoarse de store (manual_review) fara sa le atinga", async () => {
    const f = fakes([attempt("a1", "stripe", 90 * HOUR, "manual_review")]);
    const s = await reconcileStaleAttempts(f.deps({ stripe: ctl("closed") }));
    expect(f.releases).toEqual([]);
    expect(f.escalations).toEqual([]);
    expect(s.examined).toBe(0);
  });
});

describe("reconcileStaleAttempts: timeout, abort, erori de procesator (WP-RE-06 R2)", () => {
  const never = (): Promise<never> => new Promise(() => {});

  it("provider TIMEOUT la readState: încercarea rămâne neatinsă (nu se eliberează); sub 24h lăsată, peste 24h escaladată cu motiv provider_timeout", async () => {
    const hang: ProviderSessionControl = {
      replayableCreate: false,
      readState: never,
    };
    const young = fakes([attempt("a1", "revolut", 2 * HOUR)]);
    const sy = await reconcileStaleAttempts(
      young.deps({ revolut: hang }, { providerTimeoutMs: 20 }),
    );
    expect(sy).toMatchObject({ examined: 1, left: 1, released: 0, errors: 0 });
    expect(young.releases).toEqual([]);
    expect(young.escalations).toEqual([]);

    const old = fakes([attempt("a2", "revolut", 30 * HOUR)]);
    const so = await reconcileStaleAttempts(
      old.deps({ revolut: hang }, { providerTimeoutMs: 20 }),
    );
    expect(so).toMatchObject({ examined: 1, escalated: 1, released: 0 });
    expect(old.releases).toEqual([]);
    expect(old.escalations).toEqual([["a2", "provider_timeout"]]);
    expect(old.alerts.map((a) => a.reason)).toEqual(["provider_timeout"]);
  });

  it("provider TIMEOUT la cancel: nu se eliberează, încercarea e lăsată", async () => {
    const f = fakes([attempt("a1", "stripe", 2 * HOUR)]);
    const control: ProviderSessionControl = {
      replayableCreate: true,
      readState: async () => "payable",
      cancel: never,
    };
    const s = await reconcileStaleAttempts(
      f.deps({ stripe: control }, { providerTimeoutMs: 20 }),
    );
    expect(s).toMatchObject({ left: 1, released: 0 });
    expect(f.releases).toEqual([]);
  });

  it("provider TIMEOUT pe prima încercare nu blochează restul: a doua (closed) se eliberează", async () => {
    const f = fakes([
      attempt("slow", "revolut", 3 * HOUR),
      attempt("ok", "stripe", 2 * HOUR),
    ]);
    const s = await reconcileStaleAttempts(
      f.deps(
        {
          revolut: { replayableCreate: false, readState: never },
          stripe: ctl("closed"),
        },
        { providerTimeoutMs: 20 },
      ),
    );
    expect(s).toMatchObject({ examined: 2, left: 1, released: 1 });
    expect(f.releases).toEqual([["ok", "awaiting_payment"]]);
  });

  it("provider INDISPONIBIL (5xx / eroare de rețea) la readState și la cancel: fail-closed, nicio eliberare, nicio excepție scursă", async () => {
    for (const err of [
      new Error("HTTP 503 Service Unavailable"),
      Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    ]) {
      const read = fakes([attempt("r", "revolut", 2 * HOUR)]);
      const sr = await reconcileStaleAttempts(read.deps({ revolut: ctl(err) }));
      expect(sr).toMatchObject({ left: 1, released: 0, errors: 0 });
      expect(read.releases).toEqual([]);

      const canc = fakes([attempt("c", "stripe", 2 * HOUR)]);
      const sc = await reconcileStaleAttempts(
        canc.deps({
          stripe: ctl("payable", async () => {
            throw err;
          }),
        }),
      );
      expect(sc).toMatchObject({ left: 1, released: 0, errors: 0 });
      expect(canc.releases).toEqual([]);
    }
  });

  it("AbortSignal deja anulat: nicio încercare examinată, nicio scriere, aborted=true", async () => {
    const f = fakes([attempt("a1", "stripe", 2 * HOUR)]);
    const ac = new AbortController();
    ac.abort();
    const s = await reconcileStaleAttempts(
      f.deps({ stripe: ctl("closed") }, { signal: ac.signal }),
    );
    expect(s).toMatchObject({ examined: 0, released: 0, aborted: true });
    expect(f.releases).toEqual([]);
  });

  it("AbortSignal în timpul unui apel către procesator: apelul e abandonat, încercarea rămâne neatinsă, bucla se oprește", async () => {
    const f = fakes([
      attempt("a1", "revolut", 3 * HOUR),
      attempt("a2", "stripe", 2 * HOUR),
    ]);
    const ac = new AbortController();
    const s = await reconcileStaleAttempts(
      f.deps(
        {
          revolut: {
            replayableCreate: false,
            readState: () => {
              setTimeout(() => ac.abort(), 5);
              return never();
            },
          },
          stripe: ctl("closed"),
        },
        { signal: ac.signal, providerTimeoutMs: 500 },
      ),
    );
    expect(s).toMatchObject({ aborted: true, released: 0, escalated: 0 });
    expect(f.releases).toEqual([]);
    expect(f.escalations).toEqual([]);
  });

  it("refuză providerTimeoutMs invalid", async () => {
    const f = fakes([]);
    await expect(
      reconcileStaleAttempts(f.deps({}, { providerTimeoutMs: 0 })),
    ).rejects.toThrow(RangeError);
  });
});

it("never releases a session on cancellation acknowledgement alone",async()=>{
  const f=fakes([attempt("a1","stripe",30*HOUR)]);
  const result=await reconcileStaleAttempts(f.deps({stripe:ctl("payable",async()=>"cancelled")}));
  expect(result.released).toBe(0);expect(f.escalations).toEqual([["a1","provider_state_unknown"]]);
});
it("rejects an over-limit store batch before consulting the provider",async()=>{
  const f=fakes([]);const readState=jest.fn(async()=>"closed" as const);
  const store={...f.store,listStale:async()=>[attempt("a","stripe",2*HOUR),attempt("b","stripe",2*HOUR)]};
  await expect(reconcileStaleAttempts(f.deps({stripe:{replayableCreate:false,readState}},{store,limit:1}))).rejects.toThrow(/batch/);
  expect(readState).not.toHaveBeenCalled();
});

describe("Python backport: stable stale session batches",()=>{
  it("excludes every duplicate identity from provider reads and writes",async()=>{
    const f=fakes([attempt("dup","stripe",2*HOUR),attempt("dup","stripe",3*HOUR),attempt("unique","stripe",2*HOUR)]);
    const readState=jest.fn(async():Promise<ProviderSessionState>=>"closed");
    const result=await reconcileStaleAttempts(f.deps({stripe:{replayableCreate:false,readState}}));
    expect(result).toMatchObject({examined:1,released:1,errors:2});
    expect(readState).toHaveBeenCalledTimes(1);
    expect(f.releases).toEqual([["unique","awaiting_payment"]]);
  });
  it("retains later session identity despite provider mutation of the original batch",async()=>{
    const second={...attempt("a2","stripe",2*HOUR)};
    const rows=[attempt("a1","stripe",2*HOUR),second];
    const f=fakes(rows);
    const readState=jest.fn(async(session:SessionRecord):Promise<ProviderSessionState>=>{
      if(session.attemptId==="a1"){second.attemptId="foreign";second.createdAt.setTime(NOW.getTime());}
      return "closed";
    });
    expect(await reconcileStaleAttempts(f.deps({stripe:{replayableCreate:false,readState}}))).toMatchObject({examined:2,released:2});
    expect(f.releases).toEqual([["a1","awaiting_payment"],["a2","awaiting_payment"]]);
  });
  it("refuses a release after cancellation during the provider read",async()=>{
    const controller=new AbortController(),f=fakes([attempt("a1","stripe",2*HOUR)]);
    const readState=async():Promise<ProviderSessionState>=>{controller.abort();return "closed";};
    expect(await reconcileStaleAttempts(f.deps({stripe:{replayableCreate:false,readState}},{signal:controller.signal}))).toMatchObject({aborted:true,released:0});
    expect(f.releases).toEqual([]);
  });
});

it("Python backport: snapshots provider control selection before listing sessions",async()=>{
  const f=fakes([attempt("a1","stripe",2*HOUR)]);
  const readState=jest.fn(async():Promise<ProviderSessionState>=>"closed");
  const controls={stripe:{replayableCreate:false,readState}};
  const replacement=jest.fn(async():Promise<ProviderSessionState>=>"payable");
  const list=f.store.listStale;
  const store={...f.store,listStale:async(input:Parameters<StaleAttemptStore["listStale"]>[0])=>{
    controls.stripe.readState=replacement;
    return list(input);
  }};
  expect(await reconcileStaleAttempts(f.deps(controls,{store}))).toMatchObject({released:1});
  expect(readState).toHaveBeenCalledTimes(1);expect(replacement).not.toHaveBeenCalled();
});


describe("Independent reconciliation admission and cleanup boundaries",()=>{
  it("rejects each invalid option before a durable read",async()=>{
    const f=fakes([]);const listStale=jest.fn(f.store.listStale);
    for(const patch of [{providerTimeoutMs:60001},{checkAfterMs:0},{checkAfterMs:1.5},{limit:0},{limit:1001},{limit:1.5}]){
      await expect(reconcileStaleAttempts({...f.deps({}),...patch,store:{...f.store,listStale}})).rejects.toThrow("reconciler: praguri invalide");
    }
    expect(listStale).not.toHaveBeenCalled();
  });
  it("rejects malformed control containers and never invokes reflection traps",async()=>{
    const f=fakes([]);const listStale=jest.fn(f.store.listStale);
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const control=ctl("closed");
    const bad=[null,123,[],new Proxy({stripe:control},{ownKeys:trap}),
      {...{stripe:control},[Symbol("foreign")]:control},
      Object.defineProperty({stripe:control},"hidden",{value:control}),
      {stripe:null},{stripe:123},{stripe:Object.assign([],{...control})},
      {stripe:new Proxy(control,{ownKeys:trap})},
      {stripe:{...control,[Symbol("foreign")]:true}},
      {stripe:Object.defineProperty({...control},"hidden",{value:true})}];
    for(const value of bad){
      await expect(reconcileStaleAttempts({...f.deps({}),control:value as unknown as Parameters<typeof reconcileStaleAttempts>[0]["control"],store:{...f.store,listStale}})).rejects.toThrow(/Invalid provider control/);
    }
    expect(trap).not.toHaveBeenCalled();expect(listStale).not.toHaveBeenCalled();
  });
  it("rejects a proxied stale batch before inspecting any row",async()=>{
    const f=fakes([]);const forbidden=jest.fn(()=>{throw Error("unexpected trap");});
    const thenRead=jest.fn(()=>undefined);
    // Promise resolution necessarily probes then before the SDK receives the batch.
    const rows=new Proxy([attempt("a1","stripe",2*HOUR)],{
      get:(_target,key)=>key==="then"?thenRead():forbidden(),
      getOwnPropertyDescriptor:forbidden,ownKeys:forbidden,getPrototypeOf:forbidden,
    });
    await expect(reconcileStaleAttempts({...f.deps({stripe:ctl("closed")}),store:{...f.store,listStale:async()=>rows}})).rejects.toThrow("Invalid stale attempt batch");
    expect(thenRead).toHaveBeenCalled();
    expect(forbidden).not.toHaveBeenCalled();expect(f.releases).toEqual([]);
  });
  it("never dispatches malformed rows, even when remaining fields are valid",async()=>{
    const f=fakes([]);const row=attempt("a1","stripe",2*HOUR);const readState=jest.fn(async()=>"closed" as const);
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const rows=[null,123,Object.assign([],{...row}),new Proxy(row,{ownKeys:trap}),
      {...row,attemptId:""},{...row,attemptId:"a".repeat(129)},{...row,attemptId:"a b"},{...row,attemptId:1},
      {...row,provider:""},{...row,status:1},{...row,createdAt:new Date(NaN)},
      {...row,[Symbol("foreign")]:1},Object.defineProperty({...row},"hidden",{value:1}),
      Object.defineProperty({...row},"attemptId",{get:trap,enumerable:true})];
    for(const raw of rows){
      const summary=await reconcileStaleAttempts({...f.deps({stripe:{...ctl("closed"),readState}}),store:{...f.store,listStale:async()=>[raw as SessionRecord]}});
      expect(summary).toMatchObject({examined:0,released:0,errors:1});
    }
    expect(readState).not.toHaveBeenCalled();expect(trap).not.toHaveBeenCalled();expect(f.releases).toEqual([]);
  });
  it("accepts a null-prototype ordinary row without losing a confirmed release",async()=>{
    const f=fakes([]);const row=Object.assign(Object.create(null),attempt("a1","stripe",2*HOUR)) as SessionRecord;
    const summary=await reconcileStaleAttempts({...f.deps({stripe:ctl("closed")}),store:{...f.store,listStale:async()=>[row]}});
    expect(summary).toMatchObject({examined:1,released:1,errors:0});
    expect(f.releases).toEqual([["a1","awaiting_payment"]]);
  });
  it("cleans up the provider deadline and abort listener after confirmed release",async()=>{
    jest.useFakeTimers();
    const controller=new AbortController();const remove=jest.spyOn(controller.signal,"removeEventListener");
    try{
      const f=fakes([attempt("a1","stripe",2*HOUR)]);
      expect(await reconcileStaleAttempts(f.deps({stripe:ctl("closed")},{signal:controller.signal}))).toMatchObject({released:1});
      expect(jest.getTimerCount()).toBe(0);
      expect(remove).toHaveBeenCalledWith("abort",expect.any(Function));
    }finally{remove.mockRestore();jest.clearAllTimers();jest.useRealTimers();}
  });
});

describe("Independent stale batch iteration budget",()=>{
  it("terminates with an empty admitted batch without provider operations",async()=>{
    const f=fakes([]),readState=jest.fn(async()=>"closed" as const);
    expect(await reconcileStaleAttempts(f.deps({stripe:{...ctl("closed"),readState}},{limit:1}))).toMatchObject({examined:0,released:0,errors:0});
    expect(readState).not.toHaveBeenCalled();expect(f.releases).toEqual([]);
  });
  it("processes exactly the admitted limit without rejecting the last valid row",async()=>{
    const f=fakes([attempt("a1","stripe",2*HOUR),attempt("a2","stripe",2*HOUR)]);
    expect(await reconcileStaleAttempts(f.deps({stripe:ctl("closed")},{limit:2}))).toMatchObject({examined:2,released:2,errors:0});
    expect(f.releases).toEqual([["a1","awaiting_payment"],["a2","awaiting_payment"]]);
  });
});
