import { describe, expect, it, vi } from "vitest";
import { withNoUnhandledRejections } from "../../test/support/rejectionHelpers.ts";
import { createTownLoader, resetTown, saveTownSpec } from "./townClient.ts";
import { assignItemBot, placeRoom, resetFreeformTownSpec, stampRoom } from "./townEdits.ts";
import {
  DEFAULT_TOWN_SPEC,
  TownSpecValidationError,
  type FreeformTownSpec,
  type TownSpec,
} from "./townSpec.ts";

type AnyTownSpec = TownSpec | FreeformTownSpec;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setupLoader(
  fetchImpl: typeof fetch,
  options?: {
    readonly onError?: (error: unknown) => void;
    readonly setTownSpec?: (spec: AnyTownSpec | null) => void;
    readonly setTownLoadWarning?: (visible: boolean) => void;
  },
) {
  const setTownSpec = vi.fn<(spec: AnyTownSpec | null) => void>(options?.setTownSpec);
  const setTownLoadWarning = vi.fn<(visible: boolean) => void>(options?.setTownLoadWarning);
  const loader = createTownLoader(
    { setTownSpec, setTownLoadWarning },
    {
      fetchImpl,
      ...(options?.onError !== undefined ? { onError: options.onError } : {}),
    },
  );
  return { loader, setTownSpec, setTownLoadWarning };
}

function createDeferredResponse(): {
  readonly promise: Promise<Response>;
  readonly resolve: (response: Response) => void;
} {
  let resolveFn: ((response: Response) => void) | undefined;
  const promise = new Promise<Response>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: (response) => {
      resolveFn?.(response);
    },
  };
}

describe("createTownLoader", () => {
  it("fetches /api/town with cache no-store and applies a valid saved TownSpec", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null }));
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy);

    const result = await loader.reloadTown();

    expect(fetchSpy).toHaveBeenCalledWith("/api/town", { cache: "no-store" });
    expect(result).toEqual({ kind: "saved", spec: savedSpec, warning: false });
    expect(setTownSpec).toHaveBeenCalledWith(savedSpec);
    expect(setTownLoadWarning).toHaveBeenCalledWith(false);
  });

  it.each([
    {
      name: "quiet default when no town file is saved",
      payload: { spec: null, source: "default", error: null },
      expectedWarning: false,
      forbiddenSnippet: null,
    },
    {
      name: "warning default when /api/town reports an error without retaining raw details",
      payload: {
        spec: null,
        source: "default",
        error: "Invalid JSON in town file: SECRET_RAW_FILE_SNIPPET",
      },
      expectedWarning: true,
      forbiddenSnippet: "SECRET_RAW_FILE_SNIPPET",
    },
    {
      name: "warning default when a returned spec fails TownSpec validation",
      payload: {
        spec: { cols: -5, rows: 0, rooms: [], pathTiles: [], outdoorDecor: [] },
        source: "saved",
        error: null,
      },
      expectedWarning: true,
      forbiddenSnippet: null,
    },
  ])("applies $name", async ({ payload, expectedWarning, forbiddenSnippet }) => {
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(
      vi.fn<typeof fetch>().mockResolvedValue(makeJsonResponse(payload)),
    );

    const result = await loader.reloadTown();

    expect(result).toEqual({ kind: "default", spec: null, warning: expectedWarning });
    if (forbiddenSnippet !== null) {
      expect(JSON.stringify(result)).not.toContain(forbiddenSnippet);
    }
    expect(setTownSpec).toHaveBeenCalledWith(null);
    expect(setTownLoadWarning).toHaveBeenCalledWith(expectedWarning);
  });

  it("falls back to default without crashing on network errors, non-OK HTTP, invalid JSON, or malformed envelopes", async () => {
    const onError = vi.fn();
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response("{not-json", { status: 200 }))
      .mockResolvedValueOnce(makeJsonResponse("plain text"))
      .mockResolvedValueOnce(makeJsonResponse({ spec: null, error: 42 }));

    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy, { onError });

    for (let i = 0; i < 5; i += 1) {
      expect(await loader.reloadTown()).toEqual({ kind: "default", spec: null, warning: false });
    }

    expect(onError).toHaveBeenCalledTimes(5);
    expect(setTownSpec).toHaveBeenCalledTimes(5);
    expect(setTownLoadWarning).toHaveBeenCalledTimes(5);
    for (let i = 1; i <= 5; i += 1) {
      expect(setTownSpec).toHaveBeenNthCalledWith(i, null);
      expect(setTownLoadWarning).toHaveBeenNthCalledWith(i, false);
    }
  });

  it("toggles warning state and swaps specs across successive reloads", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        makeJsonResponse({ spec: null, source: "default", error: "Malformed saved file" }),
      )
      .mockResolvedValueOnce(makeJsonResponse({ spec: savedSpec, source: "saved", error: null }))
      .mockResolvedValueOnce(makeJsonResponse({ spec: null, source: "default", error: null }));

    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy);

    expect(await loader.reloadTown()).toEqual({ kind: "default", spec: null, warning: true });
    expect(setTownSpec).toHaveBeenLastCalledWith(null);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(true);

    expect(await loader.reloadTown()).toEqual({ kind: "saved", spec: savedSpec, warning: false });
    expect(setTownSpec).toHaveBeenLastCalledWith(savedSpec);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(false);

    expect(await loader.reloadTown()).toEqual({ kind: "default", spec: null, warning: false });
    expect(setTownSpec).toHaveBeenLastCalledWith(null);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(false);
  });

  it("ignores stale responses when a newer reload finishes first", async () => {
    const oldSpec = placeRoom(DEFAULT_TOWN_SPEC(), "cafe", 1, 17);
    const newSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const firstDeferred = createDeferredResponse();
    const secondDeferred = createDeferredResponse();

    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockImplementationOnce(() => secondDeferred.promise);

    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(fetchSpy);

    const firstPromise = loader.reloadTown();
    const secondPromise = loader.reloadTown();

    secondDeferred.resolve(makeJsonResponse({ spec: newSpec, source: "saved", error: null }));
    await secondPromise;

    firstDeferred.resolve(makeJsonResponse({ spec: oldSpec, source: "saved", error: null }));
    await firstPromise;

    expect(setTownSpec).toHaveBeenCalledTimes(1);
    expect(setTownSpec).toHaveBeenCalledWith(newSpec);
    expect(setTownLoadWarning).toHaveBeenCalledTimes(1);
    expect(setTownLoadWarning).toHaveBeenCalledWith(false);
  });

  it("falls back to default with warning if applying the loaded spec throws", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const onError = vi.fn();
    let shouldThrow = true;
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
      {
        onError,
        setTownSpec: () => {
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error("Compile overlap");
          }
        },
      },
    );

    const result = await loader.reloadTown();
    expect(result).toEqual({ kind: "default", spec: null, warning: true });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(setTownSpec).toHaveBeenNthCalledWith(1, savedSpec);
    expect(setTownSpec).toHaveBeenNthCalledWith(2, null);
    expect(setTownLoadWarning).toHaveBeenLastCalledWith(true);
  });

  it("never rejects when fallback paths (onError, setTownSpec(null), or setTownLoadWarning) throw", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);

    await withNoUnhandledRejections(async (consoleErrorSpy) => {
      // 1. Throwing onError during apply fallback still resets to default and shows warning banner.
      const throwingOnError = vi.fn(() => {
        throw new Error("onError boom");
      });
      let failSavedSpecOnce = true;
      const case1 = setupLoader(
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
        {
          onError: throwingOnError,
          setTownSpec: (spec) => {
            if (spec !== null && failSavedSpecOnce) {
              failSavedSpecOnce = false;
              throw new Error("Compile overlap");
            }
          },
        },
      );

      await expect(case1.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: true,
      });
      expect(case1.setTownSpec).toHaveBeenNthCalledWith(1, savedSpec);
      expect(case1.setTownSpec).toHaveBeenNthCalledWith(2, null);
      expect(case1.setTownLoadWarning).toHaveBeenLastCalledWith(true);
      expect(consoleErrorSpy).toHaveBeenCalled();

      // 2. Throwing setTownSpec(null) in fallback still sets the warning banner without rejecting.
      const onError2 = vi.fn();
      const case2 = setupLoader(
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
        {
          onError: onError2,
          setTownSpec: () => {
            throw new Error("Renderer broken");
          },
        },
      );

      await expect(case2.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: true,
      });
      expect(onError2).toHaveBeenCalledTimes(2);
      expect(case2.setTownLoadWarning).toHaveBeenLastCalledWith(true);

      // 3. Throwing setTownLoadWarning(true) in fallback leaves default town in place without rejecting.
      const onError3 = vi.fn();
      const case3 = setupLoader(
        vi
          .fn<typeof fetch>()
          .mockResolvedValue(makeJsonResponse({ spec: savedSpec, source: "saved", error: null })),
        {
          onError: onError3,
          setTownSpec: (spec) => {
            if (spec !== null) {
              throw new Error("Compile overlap");
            }
          },
          setTownLoadWarning: () => {
            throw new Error("Banner broken");
          },
        },
      );

      await expect(case3.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: true,
      });
      expect(case3.setTownSpec).toHaveBeenNthCalledWith(2, null);
      expect(onError3).toHaveBeenCalledTimes(2);

      // 4. Throwing onError on non-OK HTTP response does not double-invoke onError or reject.
      const throwingFetchOnError = vi.fn(() => {
        throw new Error("fetch onError boom");
      });
      const case4 = setupLoader(
        vi.fn<typeof fetch>().mockResolvedValue(new Response("boom", { status: 500 })),
        { onError: throwingFetchOnError },
      );

      await expect(case4.loader.reloadTown()).resolves.toEqual({
        kind: "default",
        spec: null,
        warning: false,
      });
      expect(throwingFetchOnError).toHaveBeenCalledTimes(1);
      expect(case4.setTownSpec).toHaveBeenCalledWith(null);
    });
  });

  it("does not apply results after dispose", async () => {
    const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const deferred = createDeferredResponse();
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(
      vi.fn<typeof fetch>().mockImplementationOnce(() => deferred.promise),
    );

    const pending = loader.reloadTown();
    loader.dispose();
    deferred.resolve(makeJsonResponse({ spec: savedSpec, source: "saved", error: null }));
    await pending;

    await loader.reloadTown();
    expect(setTownSpec).not.toHaveBeenCalled();
    expect(setTownLoadWarning).not.toHaveBeenCalled();
  });
});

function expectTownPutCall(
  fetchSpy: ReturnType<typeof vi.fn<typeof fetch>>,
  expectedBody: unknown,
): void {
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0] ?? [];
  expect(url).toBe("/api/town");
  expect(init?.method).toBe("PUT");
  expect(init?.headers).toEqual({ "Content-Type": "application/json" });
  expect(JSON.parse(String(init?.body))).toEqual(expectedBody);
}

async function expectRejectsMalformed200Payloads(
  invoke: (fetchImpl: typeof fetch) => Promise<AnyTownSpec>,
): Promise<void> {
  const badPayloads: readonly Response[] = [
    new Response("{bad-json", { status: 200 }),
    makeJsonResponse({ ok: true }, 200),
    makeJsonResponse(
      { spec: { cols: -1, rows: 0, rooms: [], pathTiles: [], outdoorDecor: [] } },
      200,
    ),
  ];
  for (const response of badPayloads) {
    await expect(
      invoke(vi.fn<typeof fetch>().mockResolvedValue(response)),
    ).rejects.toThrow("Invalid server response");
  }
}

describe("saveTownSpec", () => {
  it("sends PUT /api/town with application/json { spec } and returns the validated saved spec", async () => {
    const edited = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: edited, source: "saved", error: null }, 200));

    const saved = await saveTownSpec(edited, { fetchImpl: fetchSpy });

    expect(saved).toEqual(edited);
    expectTownPutCall(fetchSpy, { spec: edited });
  });

  it("surfaces the server error message on 4xx responses and falls back to HTTP status on non-JSON errors", async () => {
    const edited = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);

    const fetch422 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        makeJsonResponse(
          { error: 'Town must include at least one "cafe" room' },
          422,
        ),
      );
    await expect(saveTownSpec(edited, { fetchImpl: fetch422 })).rejects.toThrow(
      'Town must include at least one "cafe" room',
    );

    const fetch400Plain = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Bad request text", { status: 400 }));
    await expect(saveTownSpec(edited, { fetchImpl: fetch400Plain })).rejects.toThrow(
      "Save failed (HTTP 400)",
    );
  });

  it("rejects invalid input before fetching and rejects malformed 200 payloads", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const invalidInput: TownSpec = {
      cols: 0,
      rows: 10,
      rooms: [],
      pathTiles: [],
      outdoorDecor: [],
    };
    await expect(saveTownSpec(invalidInput, { fetchImpl: fetchSpy })).rejects.toThrow(
      TownSpecValidationError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    const valid = DEFAULT_TOWN_SPEC();
    await expectRejectsMalformed200Payloads((fetchImpl) => saveTownSpec(valid, { fetchImpl }));
  });
});

describe("resetTown", () => {
  it("sends PUT /api/town with application/json { reset: true } and returns the validated default spec", async () => {
    const defaultSpec = DEFAULT_TOWN_SPEC();
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        makeJsonResponse({ spec: defaultSpec, source: "saved", error: null }, 200),
      );

    const resetSpec = await resetTown({ fetchImpl: fetchSpy });

    expect(resetSpec).toEqual(defaultSpec);
    expectTownPutCall(fetchSpy, { reset: true });
  });

  it("surfaces server error messages on 4xx/5xx responses and rejects malformed 200 payloads", async () => {
    const fetch400Json = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ error: "Reset failed on server" }, 400));
    await expect(resetTown({ fetchImpl: fetch400Json })).rejects.toThrow("Reset failed on server");

    const fetch500Plain = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Internal error", { status: 500 }));
    await expect(resetTown({ fetchImpl: fetch500Plain })).rejects.toThrow(
      "Reset failed (HTTP 500)",
    );

    await expectRejectsMalformed200Payloads((fetchImpl) => resetTown({ fetchImpl }));
  });
});

describe("Schema 4 FreeformTownSpec client support", () => {
  it("loads, saves, and resets Schema 4 FreeformTownSpec payloads including item assignedBotId", async () => {
    const stamped = stampRoom(resetFreeformTownSpec(), "library", 1, 17);
    const desk = stamped.items.find((item) => item.kind === "desk");
    expect(desk).toBeDefined();
    const withAssignment =
      desk !== undefined ? assignItemBot(stamped, desk.id, "bot-synth-worker") : stamped;

    const loadFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: withAssignment, source: "saved", error: null }));
    const { loader, setTownSpec, setTownLoadWarning } = setupLoader(loadFetch);

    const loaded = await loader.reloadTown();
    expect(loaded).toEqual({ kind: "saved", spec: withAssignment, warning: false });
    expect(setTownSpec).toHaveBeenCalledWith(withAssignment);
    expect(setTownLoadWarning).toHaveBeenCalledWith(false);

    const saveFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: withAssignment, source: "saved", error: null }));
    const saved = await saveTownSpec(withAssignment, { fetchImpl: saveFetch });
    expect(saved).toEqual(withAssignment);
    expectTownPutCall(saveFetch, { spec: withAssignment });

    const defaultFreeform = resetFreeformTownSpec();
    const resetFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(makeJsonResponse({ spec: defaultFreeform, source: "saved", error: null }));
    const resetResult = await resetTown({ fetchImpl: resetFetch });
    expect(resetResult).toEqual(defaultFreeform);
    expectTownPutCall(resetFetch, { reset: true });
  });
});
