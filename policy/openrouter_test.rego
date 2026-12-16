
# Tests for policy/openrouter.rego. Inline fixtures in the shape policy/collect.ts emits. Assertions use exact sets of
# [rule, file] pairs. Only O-* rules are compared, because the other rule files share the `violations` set.
package ultrathink.policy

import rego.v1

# Every allow-listed file, each referencing OpenRouter as it does in the tree: the baseline that must pass.
# F-29: provider-only boot files reference only the quoted provider id.
provider_ref(file) := "provider" if file in openrouter_provider_only

provider_ref(file) := "host" if not file in openrouter_provider_only

allowed_sources := [{"file": file, "refs": [provider_ref(file)]} | some file in object.keys(openrouter_allowed)]

sources_input(sources) := {"sources": sources}

openrouter_summary(vs) := {[v.rule, v.file] | some v in vs; startswith(v.rule, "O-")}

test_o_baseline_allowed_files_pass if {
	vs := violations with input as sources_input(allowed_sources)
	openrouter_summary(vs) == set()
}

test_o_allow_list_has_no_services_entry if {
	every file in object.keys(openrouter_allowed) {
		not startswith(file, "services/")
	}
}

# F-29: an env reference in a provider-only boot file fails (narrow exemption).
test_o_r1_boot_config_env_reference_fails if {
	extra := [{"file": "src/ship/boot/config.ts", "refs": ["provider", "env"]}]
	vs := violations with input as sources_input(array.concat(allowed_sources, extra))
	openrouter_summary(vs) == {["O-R1", "src/ship/boot/config.ts"]}
}

# F-26: pipeline/variants carry no provider ref in the tree and are not
# provider-only; a provider/env ref there fails via the generic rule, while
# zero refs are ignored. Provider-only files with no sole provider ref are stale.
test_o_r1_boot_provider_only_files_pass_and_env_fails if {
	every f in ["src/ship/boot/pipeline.ts", "src/ship/boot/variants.ts"] {
		vs1 := violations with input as sources_input(array.concat(allowed_sources, [{"file": f, "refs": ["provider"]}]))
		openrouter_summary(vs1) == {["O-R1", f]}
		vs2 := violations with input as sources_input(array.concat(allowed_sources, [{"file": f, "refs": []}]))
		openrouter_summary(vs2) == set()
	}
}

test_o_r1_provider_only_stale_entry_fails if {
	remaining := [source | some source in allowed_sources; source.file != "src/ship/boot/fixtures/boot-config.json"]
	vs := violations with input as sources_input(remaining)
	openrouter_summary(vs) == {["O-R1", "src/ship/boot/fixtures/boot-config.json"]}
}

# F-32: mixed refs on a provider-only file emit exactly one raw O-R1 violation.
test_o_r1_provider_only_mixed_refs_single_violation if {
	base := [source | some source in allowed_sources; source.file != "src/ship/boot/config.ts"]
	vs := violations with input as sources_input(array.concat(base, [{"file": "src/ship/boot/config.ts", "refs": ["provider", "env"]}]))
	raw := [v | some v in vs; v.rule == "O-R1"; v.file == "src/ship/boot/config.ts"]
	count(raw) == 1
}

# F-27: absent/zero-ref provider-only file emits exactly one raw O-R1.
test_o_r1_provider_only_absent_single_violation if {
	base := [source | some source in allowed_sources; source.file != "src/ship/boot/config.ts"]
	vs := violations with input as sources_input(base)
	raw := [v | some v in vs; v.rule == "O-R1"; v.file == "src/ship/boot/config.ts"]
	count(raw) == 1
	vs2 := violations with input as sources_input(array.concat(base, [{"file": "src/ship/boot/config.ts", "refs": []}]))
	raw2 := [v | some v in vs2; v.rule == "O-R1"; v.file == "src/ship/boot/config.ts"]
	count(raw2) == 1
}

test_o_r1_new_host_reference_fails if {
	extra := [{"file": "src/new.ts", "refs": ["host"]}]
	vs := violations with input as sources_input(array.concat(allowed_sources, extra))
	openrouter_summary(vs) == {["O-R1", "src/new.ts"]}
}

test_o_r1_detail_names_every_kind if {
	extra := [{"file": "src/new.ts", "refs": ["env", "symbol"]}]
	vs := violations with input as sources_input(array.concat(allowed_sources, extra))
	details := {v.detail | some v in vs; v.file == "src/new.ts"}
	details == {"src/new.ts: OpenRouter is for Jev decisions only (env, symbol)"}
}

test_o_r1_service_file_fails if {
	extra := [{"file": "services/ultrathink/engine/openrouter.ts", "refs": ["symbol"]}]
	vs := violations with input as sources_input(array.concat(allowed_sources, extra))
	openrouter_summary(vs) == {["O-R1", "services/ultrathink/engine/openrouter.ts"]}
}

test_o_r1_file_without_refs_is_ignored if {
	extra := [{"file": "src/clean.ts", "refs": []}]
	vs := violations with input as sources_input(array.concat(allowed_sources, extra))
	openrouter_summary(vs) == set()
}

test_o_r1_stale_allow_list_entry_fails if {
	remaining := [source | some source in allowed_sources; source.file != "src/mcp/cli.ts"]
	vs := violations with input as sources_input(remaining)
	openrouter_summary(vs) == {["O-R1", "src/mcp/cli.ts"]}
}

test_o_r1_allow_listed_file_with_empty_refs_is_stale if {
	other := [source | some source in allowed_sources; source.file != "src/mcp/cli.ts"]
	quiet := [{"file": "src/mcp/cli.ts", "refs": []}]
	vs := violations with input as sources_input(array.concat(other, quiet))
	openrouter_summary(vs) == {["O-R1", "src/mcp/cli.ts"]}
}
