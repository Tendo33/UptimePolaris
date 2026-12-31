package polaris

import "math"

func probeResultDetails(kind string, input Object, stepCount int) (Object, bool) {
	result := Object{}
	if raw, present := input["steps"]; present {
		steps, ok := raw.([]any)
		if kind != "http_chain" || !ok || len(steps) > min(5, stepCount) {
			return nil, false
		}
		for index, raw := range steps {
			step := object(raw)
			if len(step) != 6 || !validNumber(step["index"]) || number(step["index"]) != float64(index+1) ||
				!resultText(step["name"], 1024) || !resultText(step["message"], 512) ||
				!resultNumber(step["statusCode"], 0, 999) || number(step["statusCode"]) != math.Trunc(number(step["statusCode"])) ||
				!resultNumber(step["latencyMs"], 0, 3600000) {
				return nil, false
			}
			if _, ok := step["ok"].(bool); !ok {
				return nil, false
			}
		}
		result["steps"] = steps
	}
	if days, present := input["days_left"]; present {
		if (kind != "tls" && kind != "rdap") || !resultNumber(days, -365000, 365000) {
			return nil, false
		}
		result["daysLeft"] = days
	}
	if raw, present := input["registration"]; present {
		value := object(raw)
		states := stringsOf(value["statuses"])
		if kind != "rdap" || result["daysLeft"] == nil || number(input["status_code"]) != 200 || len(value) != 2 || len(states) != len(array(value["statuses"])) {
			return nil, false
		}
		snapshot := registrationSnapshot(str(value, "registrar"), states)
		if snapshot == nil {
			return nil, false
		}
		result["registration"] = snapshot
	}
	if raw, present := input["records"]; present {
		records, ok := raw.([]any)
		if kind != "dns" || !ok || len(records) > 64 {
			return nil, false
		}
		for _, value := range records {
			if !resultText(value, 4096) {
				return nil, false
			}
		}
		result["records"] = records
	}
	return result, true
}

func resultText(value any, limit int) bool {
	text, ok := value.(string)
	return ok && len(text) <= limit
}

func resultNumber(value any, min, max float64) bool {
	return validNumber(value) && number(value) >= min && number(value) <= max
}

func checkResultDetails(result CheckResult) Object {
	details := Object{}
	if result.Steps != nil {
		details["steps"] = result.Steps
	}
	if result.DaysLeft != nil {
		details["daysLeft"] = *result.DaysLeft
	}
	if result.Records != nil {
		details["records"] = result.Records
	}
	return details
}
