package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRunUpdateUsesForkReleasesWithoutInvokingBrew(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Homebrew uses a Unix executable")
	}

	// Report a prefix containing the test binary, and record even a --prefix
	// probe. Neither release lookup failures nor upgrades should consult brew.
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "brew"), []byte("#!/bin/sh\necho \"$@\" >> \"$0.calls\"\necho /\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)

	for _, latestAvailable := range []bool{false, true} {
		t.Run(fmt.Sprintf("latestAvailable=%t", latestAvailable), func(t *testing.T) {
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/repos/paswolf/multica/releases/latest":
					if latestAvailable {
						fmt.Fprint(w, `{"tag_name":"v9.9.9-paswolf.1"}`)
						return
					}
				case "/repos/paswolf/multica/releases/tags/v9.9.9-paswolf.1":
					w.WriteHeader(http.StatusNotFound)
					return
				default:
					t.Errorf("unexpected release request: %s", r.URL.Path)
				}
				w.WriteHeader(http.StatusServiceUnavailable)
			}))
			defer api.Close()
			t.Setenv("MULTICA_RELEASE_API_BASE_URL", api.URL)

			want := "release API returned 503"
			if latestAvailable {
				want = "release API returned 404"
			}
			if err := runUpdate(nil, nil); err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("runUpdate error = %v, want %q", err, want)
			}
			if calls, err := os.ReadFile(filepath.Join(bin, "brew.calls")); !os.IsNotExist(err) {
				t.Fatalf("unexpected brew invocation: %q (read error: %v)", calls, err)
			}
		})
	}
}

func TestRunUpdateRejectsNonPositiveDownloadTimeout(t *testing.T) {
	orig := updateDownloadTimeout
	updateDownloadTimeout = 0
	t.Cleanup(func() { updateDownloadTimeout = orig })

	err := runUpdate(nil, nil)
	if err == nil || !strings.Contains(err.Error(), "download timeout must be greater than zero") {
		t.Fatalf("runUpdate error = %v, want download timeout validation", err)
	}
}
