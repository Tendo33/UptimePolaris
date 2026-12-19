package polaris

import (
	"context"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/XingLingQAQ/uptime/backends/go/internal/githubmirror"
)

type themeStoreIndexItem struct {
	item      ThemeStoreItem
	sourceURL string
}
type themeStoreIndex struct {
	key       string
	expiresAt time.Time
	items     []themeStoreIndexItem
	errors    []ThemeStoreError
}
type themeStoreState struct {
	mu       sync.Mutex
	index    *themeStoreIndex
	revision uint64
}

func (a *App) themeStoreSources(ctx context.Context) ([]ThemeStoreSource, error) {
	stored, err := a.store.get(ctx, "config", "theme_store_sources")
	if err != nil {
		return nil, err
	}
	if stored == nil {
		return themeStoreSources(nil), nil
	}
	return validateThemeStoreSources(stored)
}

func (a *App) readThemeStoreRegistry(ctx context.Context, address string) (*ThemeStoreRegistry, error) {
	mirror, err := a.githubMirror(ctx)
	if err != nil {
		return nil, err
	}
	return a.readThemeStoreRegistryWithMirror(ctx, address, mirror)
}

func (a *App) readThemeStoreRegistryWithMirror(ctx context.Context, address, mirror string) (*ThemeStoreRegistry, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	client := a.themeStoreClient
	if client == nil {
		client = a.subscriptionClient
	}
	for redirects := 0; ; redirects++ {
		normalized, err := themeStoreURL(address, false)
		if err != nil {
			return nil, err
		}
		useMirror := mirror != "" && githubmirror.IsTargetString(normalized)
		requestURL := normalized
		if useMirror {
			requestURL = githubmirror.Rewrite(normalized, mirror)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL, nil)
		if err != nil {
			return nil, failure("theme_store_fetch_failed", 502)
		}
		req.Header.Set("Accept", "application/json")
		response, err := client.Do(req)
		if err != nil {
			return nil, failure("theme_store_fetch_failed", 502)
		}
		if response.StatusCode == 301 || response.StatusCode == 302 || response.StatusCode == 303 || response.StatusCode == 307 || response.StatusCode == 308 {
			response.Body.Close()
			location := response.Header.Get("Location")
			if location == "" || redirects >= 3 {
				return nil, failure("theme_store_fetch_failed", 502)
			}
			next, err := req.URL.Parse(location)
			if err != nil {
				return nil, failure("theme_store_fetch_failed", 502)
			}
			if useMirror {
				canonical, _, ok := githubmirror.Unwrap(next.String(), mirror)
				if !ok {
					return nil, failure("theme_store_fetch_failed", 502)
				}
				address = canonical
			} else {
				address = next.String()
			}
			continue
		}
		if response.StatusCode != 200 {
			response.Body.Close()
			return nil, failure("theme_store_fetch_failed", 502)
		}
		if response.ContentLength > themeStoreRegistryBytes {
			response.Body.Close()
			return nil, failure("theme_store_registry_too_large", 400)
		}
		raw, err := io.ReadAll(io.LimitReader(response.Body, themeStoreRegistryBytes+1))
		response.Body.Close()
		if err != nil {
			return nil, failure("theme_store_fetch_failed", 502)
		}
		return parseThemeStoreRegistry(raw)
	}
}

func (a *App) themeStoreCatalog(ctx context.Context, sources []ThemeStoreSource, refresh bool) *themeStoreIndex {
	mirror, mirrorErr := a.githubMirror(ctx)
	if mirrorErr != nil {
		index := &themeStoreIndex{key: "", items: []themeStoreIndexItem{}, errors: []ThemeStoreError{}}
		for _, source := range sources {
			if source.Enabled {
				index.errors = append(index.errors, ThemeStoreError{URL: source.URL, Error: mirrorErr.Error()})
			}
		}
		return index
	}
	a.themeStore.mu.Lock()
	key := encode(Object{"sources": sources, "mirror": mirror})
	if index := a.themeStore.index; !refresh && index != nil && index.key == key && time.Now().Before(index.expiresAt) {
		a.themeStore.mu.Unlock()
		return index
	}
	revision := a.themeStore.revision
	a.themeStore.mu.Unlock()
	index := &themeStoreIndex{key: key, items: []themeStoreIndexItem{}, errors: []ThemeStoreError{}}
	for _, source := range sources {
		if !source.Enabled {
			continue
		}
		registry, err := a.readThemeStoreRegistryWithMirror(ctx, source.URL, mirror)
		if err != nil {
			index.errors = append(index.errors, ThemeStoreError{URL: source.URL, Error: err.Error()})
			continue
		}
		for _, item := range registry.Themes {
			index.items = append(index.items, themeStoreIndexItem{item, source.URL})
		}
	}
	index.expiresAt = time.Now().Add(themeStoreCacheSeconds * time.Second)
	a.themeStore.mu.Lock()
	if revision == a.themeStore.revision {
		a.themeStore.index = index
	}
	a.themeStore.mu.Unlock()
	return index
}

func (a *App) themeStoreRoutes() {
	a.route("GET /api/themes/store/sources", false, func(w http.ResponseWriter, r *http.Request) error {
		sources, err := a.themeStoreSources(r.Context())
		if err != nil {
			return err
		}
		respond(w, 200, Object{"sources": sources})
		return nil
	})
	a.route("PUT /api/themes/store/sources", false, func(w http.ResponseWriter, r *http.Request) error {
		value, err := body(r)
		if err != nil {
			return failure("theme_store_sources_invalid", 400)
		}
		sources, err := validateThemeStoreSources(value)
		if err != nil {
			return err
		}
		a.themeStore.mu.Lock()
		defer a.themeStore.mu.Unlock()
		if err = a.store.put(r.Context(), "config", "theme_store_sources", Object{"sources": sources}); err != nil {
			return err
		}
		a.themeStore.index = nil
		a.themeStore.revision++
		respond(w, 200, Object{"sources": sources})
		return nil
	})
	a.route("GET /api/themes/store", false, func(w http.ResponseWriter, r *http.Request) error {
		sources, err := a.themeStoreSources(r.Context())
		if err != nil {
			return err
		}
		index := a.themeStoreCatalog(r.Context(), sources, r.URL.Query().Get("refresh") == "1")
		themes, err := a.store.list(r.Context(), "theme")
		if err != nil {
			return err
		}
		installed := map[string]string{}
		for _, row := range themes {
			if !boolean(row["deleting"]) {
				installed[str(row, "short")] = str(row, "version")
			}
		}
		items := []ThemeStoreCatalogItem{}
		for _, row := range index.items {
			var version *string
			if v, ok := installed[row.item.Short]; ok {
				version = &v
			}
			items = append(items, themeStoreCatalogItem(row.item, row.sourceURL, version))
		}
		respond(w, 200, Object{"sources": sources, "items": items, "errors": index.errors})
		return nil
	})
}
