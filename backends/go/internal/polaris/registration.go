package polaris

import (
	"slices"
	"strings"
	"unicode"
)

// A snapshot is useful only when the registry supplied both fields. Keep the
// last complete observation across transient errors and partial responses.
func registrationSnapshot(name string, states []string) Object {
	valid := func(s string, max int) bool {
		return len(s) <= max && strings.TrimSpace(s) != "" && strings.IndexFunc(s, unicode.IsControl) < 0
	}
	normalize := func(s string) string { return strings.ToLower(strings.Join(strings.Fields(s), " ")) }
	if !valid(name, 128) || len(states) == 0 || len(states) > 32 {
		return nil
	}
	values := make([]string, 0, len(states))
	for _, state := range states {
		if !valid(state, 64) {
			return nil
		}
		values = append(values, normalize(state))
	}
	slices.Sort(values)
	return Object{"registrar": normalize(name), "statuses": slices.Compact(values)}
}

func registrationChange(before, after Object) string {
	if before == nil || after == nil {
		return ""
	}
	changes := []string{}
	if str(before, "registrar") != str(after, "registrar") {
		changes = append(changes, "registrar: "+str(before, "registrar")+" → "+str(after, "registrar"))
	}
	difference := func(label string, from, to Object) {
		values := []string{}
		other := stringsOf(to["statuses"])
		for _, v := range stringsOf(from["statuses"]) {
			if !slices.Contains(other, v) {
				values = append(values, v)
			}
		}
		if len(values) > 0 {
			changes = append(changes, label+strings.Join(values, ", "))
		}
	}
	difference("removed: ", before, after)
	difference("added: ", after, before)
	if len(changes) == 0 {
		return ""
	}
	return "RDAP changed · " + strings.Join(changes, " · ")
}

func agreedRegistration(samples []Object, count int) Object {
	if len(samples) != count {
		return nil
	}
	var first Object
	for _, sample := range samples {
		value := object(object(sample["primary"])["registration"])
		if value == nil || registrationChange(first, value) != "" {
			return nil
		}
		first = value
	}
	return first
}

func updateRegistration(m, previous, live, snapshot Object) string {
	if str(m, "type") != "rdap" {
		return ""
	}
	target := str(m, "target")
	live["rdapTarget"] = target
	var prior Object
	if str(previous, "rdapTarget") == target {
		prior = object(previous["registration"])
		if prior == nil {
			prior = object(previous["rdapBaseline"])
		}
	}
	if snapshot == nil || integer(live, "st") == 4 {
		if prior != nil {
			live["rdapBaseline"] = prior
		}
		return ""
	}
	live["registration"] = snapshot
	return registrationChange(prior, snapshot)
}
