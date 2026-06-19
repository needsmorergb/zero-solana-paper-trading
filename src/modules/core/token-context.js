/**
 * Token Context Resolver
 * Determines the active token mint and source site.
 * Platform is set once via init() — no hostname checks at resolve time.
 */

export const TokenContextResolver = {
  _platform: null, // 'axiom' | 'padre'
  _cache: {
    lastUrl: null,
    lastResult: { activeMint: null, activeSymbol: null, sourceSite: "unknown" },
    lastDomScanAt: 0,
  },

  init(platformName) {
    if (platformName === "Axiom") this._platform = "axiom";
    else if (platformName === "Padre") this._platform = "padre";
    else if (platformName === "Trojan") this._platform = "trojan";
    else if (platformName === "GMGN") this._platform = "gmgn";
    else if (platformName === "Birdeye") this._platform = "birdeye";
    else if (platformName === "DexScreener") this._platform = "dexscreener";
    else if (platformName === "BullX") this._platform = "bullx";
    else if (platformName === "Photon") this._platform = "photon";
    else this._platform = "unknown";
  },

  /**
   * Check if the current URL looks like a token detail page.
   * This prevents DOM scanning on homepage/explore pages that have token links.
   */
  _isTokenPageUrl(url, platform) {
    if (platform === "axiom") {
      // Axiom token pages: /meme/<address>, /pulse/<address>, or /t/<address>
      return /\/(?:meme|pulse|t)\/[a-zA-Z0-9]{20,}/.test(url);
    }
    if (platform === "padre") {
      // Padre token pages: /terminal/<address> or similar patterns with long addresses
      return /\/terminal\/[a-zA-Z0-9]{20,}/.test(url) || /\/[a-zA-Z0-9]{32,44}(?:[/?#]|$)/.test(url);
    }
    if (platform === "bullx") {
      // BullX token pages: /terminal?chainId=solana&address=<mint>
      // Also accepts numeric Solana chain ID 1399811149
      return /[?&]address=[1-9A-HJ-NP-Za-km-z]{32,44}/.test(url)
        && /[?&]chainId=(?:solana|1399811149)/.test(url);
    }
    if (platform === "trojan") {
      // Trojan token pages: /terminal?token=<mint> or /terminal/<mint>
      return /[?&](?:token|address|mint)=[1-9A-HJ-NP-Za-km-z]{32,44}/.test(url)
        || /\/[1-9A-HJ-NP-Za-km-z]{32,44}(?:[/?#]|$)/.test(url);
    }
    if (platform === "dexscreener") {
      // DexScreener Solana token pages: /solana/<mint>
      return /dexscreener\.com\/solana\/[1-9A-HJ-NP-Za-km-z]{32,44}/.test(url);
    }
    if (platform === "photon") {
      // Photon token pages: /en/lp/<mint>, /en/r/<mint>, plus query/hash suffixes
      return /\/(?:en\/)?(?:lp|r|token)\/[1-9A-HJ-NP-Za-km-z]{32,44}/.test(url)
        || /\/[1-9A-HJ-NP-Za-km-z]{32,44}(?:[/?#]|$)/.test(url);
    }
    if (platform === "gmgn") {
      // GMGN token pages: /sol/token/<mint> (Solana only — bsc/eth guarded in bridge)
      return /gmgn\.ai\/sol\/token\/[1-9A-HJ-NP-Za-km-z]{32,44}/.test(url);
    }
    if (platform === "birdeye") {
      // Birdeye token pages: /token/<mint>?chain=solana (chain param optional, defaults solana)
      return /\/token\/[1-9A-HJ-NP-Za-km-z]{32,44}/.test(url)
        && !/[?&]chain=(?!solana|sol)/.test(url); // exclude non-Solana chains
    }
    // For other platforms, assume any page with a long address in URL is a token page
    return /[a-zA-Z0-9]{32,44}/.test(url);
  },

  resolve() {
    const url = window.location.href;
    const now = Date.now();
    const urlChanged = url !== this._cache.lastUrl;
    const sourceSite = this._platform || "unknown";
    let activeMint = null;
    let activeSymbol = null;

    // Check if URL indicates we're on a token page (for Axiom/Padre)
    const isTokenPageUrl = this._isTokenPageUrl(url, sourceSite);

    // --- Platform-specific title parsing ---
    if (sourceSite === "axiom") {
      const title = document.title || "";
      const words = title.replace(/[|$-]/g, " ").trim().split(/\s+/);
      for (const w of words) {
        if (w.length >= 2 && w.length <= 10 && /^[A-Z0-9]+$/.test(w)) {
          activeSymbol = w;
          break;
        }
      }
    } else if (sourceSite === "padre") {
      const title = document.title || "";
      const cleaned = title.replace(/\s*[↓↑]\s*\$[\d,.]+[KMB]?\s*$/i, "").trim();
      const m = cleaned.match(/([A-Z0-9]+)\s*\//i);
      if (m) activeSymbol = m[1].toUpperCase();
      if (!activeSymbol && cleaned) {
        const parts = cleaned.split("|")[0]?.trim();
        if (parts && parts.length <= 12) activeSymbol = parts.toUpperCase();
      }
    }

    // Axiom /t/<mint> URLs contain the token mint directly (newer format).
    // /meme/ and /pulse/ URLs contain pool addresses — those still need DOM scanning.
    if (sourceSite === "axiom") {
      const axiomTMatch = url.match(/\/t\/([1-9A-HJ-NP-Za-km-z]{32,44})/);
      if (axiomTMatch) activeMint = axiomTMatch[1];
    }

    // On Padre, Axiom (legacy /meme/ /pulse/), AND Photon, the URL contains a pool/pair address, not the token mint.
    // We rely on DOM/link scanning (solscan links, pump.fun links, CA: text) to find the real CA.
    // Only use URL extraction on platforms where the URL reliably contains the token mint.
    if (sourceSite !== "padre" && sourceSite !== "axiom" && sourceSite !== "photon") {
      const mintMatch =
        url.match(/\/trade\/(?:solana\/)?([a-zA-Z0-9]{32,44})/) ||
        url.match(/\/token\/(?:solana\/)?([a-zA-Z0-9]{32,44})/) ||
        url.match(/\/terminal\/(?:solana\/)?([a-zA-Z0-9]{32,44})/) ||
        url.match(/\/meme\/([a-zA-Z0-9]{32,44})/);

      if (mintMatch && mintMatch[1]) {
        activeMint = mintMatch[1];
      }

      if (!activeMint) {
        const urlParamMatch = url.match(
          /[?&](?:mint|token|address)=([1-9A-HJ-NP-Za-km-z]{32,44})/i
        );
        if (urlParamMatch) activeMint = urlParamMatch[1];
      }

      if (!activeMint) {
        const allMints = url.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g);
        if (allMints) activeMint = allMints.find((m) => m.length >= 32 && m.length <= 44);
      }
    }

    // Only scan DOM for mints when URL indicates we're on a token page
    // This prevents false positives from token links on homepage/explore pages
    if (!isTokenPageUrl && sourceSite !== "axiom") {
      // Not on a token page — clear any cached mint and return early
      const result = { activeMint: null, activeSymbol: null, sourceSite };
      this._cache.lastUrl = url;
      this._cache.lastResult = result;
      return result;
    }

    // Padre + Axiom need DOM scanning for mint (URL has pool address, not token mint)
    // Use shorter throttle (500ms) for responsive CA detection
    const domScanThrottle = sourceSite === "padre" || sourceSite === "axiom" ? 500 : 1500;
    const shouldScanDom =
      urlChanged || (!activeMint && now - this._cache.lastDomScanAt > domScanThrottle);
    if (!activeMint && shouldScanDom) {
      this._cache.lastDomScanAt = now;

      // Padre: prioritize "CA:" text nodes over data-address attributes (to avoid false positives from holder tables)
      if (sourceSite === "padre") {
        try {
          const walker = document.createTreeWalker(
            document.body || document.documentElement,
            NodeFilter.SHOW_TEXT
          );
          let seen = 0;
          while (walker.nextNode() && seen < 50) {
            const text = walker.currentNode?.nodeValue || "";
            if (!text.includes("CA:") && !text.includes("DA:")) {
              seen += 1;
              continue;
            }
            // Try full mint in text first
            const mm = text.match(/(?:CA|DA):\s*([1-9A-HJ-NP-Za-km-z]{32,44})/);
            if (mm) {
              activeMint = mm[1];
              break;
            }
            // Walk up DOM tree to find nearby link with full mint
            let container = walker.currentNode?.parentElement;
            for (let depth = 0; depth < 5 && container && !activeMint; depth++) {
              const nearbyLinks = container.querySelectorAll("a[href]");
              for (const link of nearbyLinks) {
                const href = link.href || "";
                const hm = href.match(/([1-9A-HJ-NP-Za-km-z]{32,44})/);
                if (hm && hm[1].length >= 32) {
                  activeMint = hm[1];
                  break;
                }
              }
              container = container.parentElement;
            }
            if (activeMint) break;
            seen += 1;
          }
        } catch (e) { /* swallowed */ }

        // Padre: fallback to pump.fun/solscan links
        if (!activeMint) {
          try {
            const links = document.querySelectorAll(
              'a[href*="pump.fun"], a[href*="solscan"], a[href*="solana.fm"], a[href*="birdeye"]'
            );
            for (const link of links) {
              const match = link.href.match(/([1-9A-HJ-NP-Za-km-z]{32,44})/);
              if (match && match[1]) {
                activeMint = match[1];
                break;
              }
            }
          } catch (e) { /* swallowed */ }
        }

        // Padre: last resort — data-address attributes (prone to false positives)
        if (!activeMint) {
          try {
            const addrNodes = document.querySelectorAll("[data-address]");
            for (const node of addrNodes) {
              const val = node.getAttribute("data-address");
              if (val && /[1-9A-HJ-NP-Za-km-z]{32,44}/.test(val)) {
                const match = val.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
                if (match) {
                  activeMint = match[0];
                  break;
                }
              }
            }
          } catch (e) { /* swallowed */ }
        }
      } else if (sourceSite === "axiom") {
        // Axiom CA detection strategy:
        // Axiom's URL /meme/<addr> contains a POOL address, not the token mint.
        // The "CA:" text is truncated with copy buttons (not links).
        // Most reliable source: the Birdeye chart embed iframe whose src contains
        // the token mint directly (e.g. birdeye.so/tv-widget/<mint>?theme=axiom...).

        // Step 1: Extract token mint from chart embed iframe src
        try {
          const iframes = document.querySelectorAll("iframe[src]");
          for (const iframe of iframes) {
            const src = iframe.src || iframe.getAttribute("src") || "";
            // Birdeye/Axiom chart embed: src contains theme=axiom and the mint in the path
            if (src.includes("theme=axiom") || src.includes("embed_id=")) {
              const iframeMint = src.match(/\/([1-9A-HJ-NP-Za-km-z]{32,44})\?/);
              if (iframeMint) {
                activeMint = iframeMint[1];
                break;
              }
            }
          }
        } catch (e) { /* swallowed */ }

        // Step 2: "CA:" text walker — find full CA from text or nearby elements
        if (!activeMint) {
          try {
            const walker = document.createTreeWalker(
              document.body || document.documentElement,
              NodeFilter.SHOW_TEXT
            );
            let seen = 0;
            while (walker.nextNode() && seen < 50) {
              const text = walker.currentNode?.nodeValue || "";
              if (!text.includes("CA:")) {
                seen += 1;
                continue;
              }
              // Try full mint in text (non-truncated)
              const mm = text.match(/CA:\s*([1-9A-HJ-NP-Za-km-z]{32,44})/);
              if (mm) {
                activeMint = mm[1];
                break;
              }
              // Truncated CA — walk up DOM to find nearby <a> links with full address
              let container = walker.currentNode?.parentElement;
              for (let depth = 0; depth < 5 && container && !activeMint; depth++) {
                const nearbyLinks = container.querySelectorAll("a[href]");
                for (const link of nearbyLinks) {
                  const href = link.href || "";
                  const hm = href.match(/([1-9A-HJ-NP-Za-km-z]{32,44})/);
                  if (hm && hm[1].length >= 32) {
                    activeMint = hm[1];
                    break;
                  }
                }
                container = container.parentElement;
              }
              if (activeMint) break;
              seen += 1;
            }
          } catch (e) { /* swallowed */ }
        }

        // Step 3: solscan/pump.fun links anywhere on the page
        if (!activeMint) {
          try {
            const links = document.querySelectorAll(
              'a[href*="solscan"], a[href*="solana.fm"], a[href*="birdeye"], a[href*="pump.fun"]'
            );
            for (const link of links) {
              const match = link.href.match(/([1-9A-HJ-NP-Za-km-z]{32,44})/);
              const isAccountLink = link.href.includes("/account/");
              if (match && match[1] && !isAccountLink) {
                activeMint = match[1];
                break;
              }
            }
          } catch (e) { /* swallowed */ }
        }
      } else {
        // All other platforms: use original scan order (attributes → links → text)
        const attrSelectors = [
          "[data-mint]",
          "[data-token]",
          "[data-token-address]",
          "[data-address]",
          "[data-ca]",
        ];

        try {
          const attrNodes = document.querySelectorAll(attrSelectors.join(","));
          for (const node of attrNodes) {
            for (const attr of [
              "data-mint",
              "data-token",
              "data-token-address",
              "data-address",
              "data-ca",
            ]) {
              const val = node.getAttribute(attr);
              if (val && /[1-9A-HJ-NP-Za-km-z]{32,44}/.test(val)) {
                const match = val.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
                if (match) {
                  activeMint = match[0];
                  break;
                }
              }
            }
            if (activeMint) break;
          }
        } catch (e) { /* swallowed */ }

        if (!activeMint) {
          try {
            const links = document.querySelectorAll(
              'a[href*="solscan"], a[href*="solana.fm"], a[href*="birdeye"], a[href*="bullx"], a[href*="pump.fun"]'
            );
            for (const link of links) {
              const match = link.href.match(/([a-zA-Z0-9]{32,44})/);
              // Skip /account/ links except on Photon where token CA links use /account/
              const isAccountLink = link.href.includes("/account/");
              if (match && match[1] && (!isAccountLink || sourceSite === "photon")) {
                activeMint = match[1];
                break;
              }
            }
          } catch (e) { /* swallowed */ }
        }

        if (!activeMint) {
          try {
            const walker = document.createTreeWalker(
              document.body || document.documentElement,
              NodeFilter.SHOW_TEXT
            );
            let seen = 0;
            while (walker.nextNode() && seen < 50) {
              const text = walker.currentNode?.nodeValue || "";
              if (!text.includes("CA:") && !text.includes("DA:")) {
                seen += 1;
                continue;
              }
              // Try full mint in text first
              const mm = text.match(/(?:CA|DA):\s*([1-9A-HJ-NP-Za-km-z]{32,44})/);
              if (mm) {
                activeMint = mm[1];
                break;
              }
              // Axiom: CA text is truncated (e.g. "CA: DNnz...pump") but the
              // adjacent <a> element's href contains the full address.
              // Walk up the DOM tree to find a nearby link with the full mint.
              let container = walker.currentNode?.parentElement;
              for (let depth = 0; depth < 5 && container && !activeMint; depth++) {
                const nearbyLinks = container.querySelectorAll("a[href]");
                for (const link of nearbyLinks) {
                  const href = link.href || "";
                  const hm = href.match(/([1-9A-HJ-NP-Za-km-z]{32,44})/);
                  if (hm && hm[1].length >= 32) {
                    activeMint = hm[1];
                    break;
                  }
                }
                container = container.parentElement;
              }
              if (activeMint) break;
              seen += 1;
            }
          } catch (e) { /* swallowed */ }
        }
      }
    }

    if (!activeMint && !urlChanged) {
      activeMint = this._cache.lastResult.activeMint;
    }
    if (!activeSymbol && !urlChanged) {
      activeSymbol = this._cache.lastResult.activeSymbol;
    }

    const result = { activeMint, activeSymbol, sourceSite };
    this._cache.lastUrl = url;
    this._cache.lastResult = result;
    return result;
  },
};
