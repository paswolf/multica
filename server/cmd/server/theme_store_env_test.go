package main

import "testing"

func TestThemeStoreFromEnv(t *testing.T) {
	cases := []struct {
		name  string
		value string
		on    bool
	}{
		{"unset keeps the official registry", "", true},
		{"custom registry", "https://themes.example.com/index.json", true},
		{"off", "off", false},
		{"off is case-insensitive", " OFF ", false},
		{"invalid URL", "not a url", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("MULTICA_THEME_REGISTRY_URL", tc.value)
			if got := themeStoreFromEnv() != nil; got != tc.on {
				t.Fatalf("MULTICA_THEME_REGISTRY_URL=%q: store on = %v, want %v", tc.value, got, tc.on)
			}
		})
	}
}
