import { useId } from "react";
import type { CoderParameter } from "@assistant/shared/gatewayUi";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../components/ui/field.tsx";
import { Input } from "../components/ui/input.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "../components/ui/native-select.tsx";
import { Textarea } from "../components/ui/textarea.tsx";

function listValue(value: string | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? "[]");
    if (
      Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string")
    )
      return parsed;
  } catch {
    // The projected form and its diagnostics, not the editor, decide validity.
  }
  return [];
}

function labelOf(parameter: CoderParameter) {
  return parameter.displayName || parameter.name;
}

export function CoderField({
  parameter,
  value,
  locked,
  disabled,
  edited,
  invalid,
  onEdit,
  onReset,
}: {
  parameter: CoderParameter;
  value: string | undefined;
  locked: "preset" | "immutable" | undefined;
  disabled: boolean;
  edited: boolean;
  invalid: boolean;
  onEdit: (value: string) => void;
  onReset: () => void;
}) {
  const id = useId();
  const label = labelOf(parameter);
  const { masked, ephemeral, type, formType, options, validation } = parameter;
  if (masked || ephemeral)
    return (
      <Field>
        <p className="text-sm font-medium wrap-anywhere">{label}</p>
        <FieldDescription>
          {ephemeral
            ? "Temporary value. Coder uses its template default at build time."
            : "Hidden value. It cannot be set here."}
        </FieldDescription>
      </Field>
    );
  if (locked)
    return (
      <Field>
        <p className="text-sm font-medium wrap-anywhere">{label}</p>
        <p className="text-sm wrap-anywhere">
          {value === undefined ? "No value shown" : value === "" ? '""' : value}
        </p>
        <FieldDescription>
          {locked === "preset"
            ? "Set by this preset."
            : "Fixed for this workspace."}
        </FieldDescription>
      </Field>
    );

  const descriptionId = `${id}-description`;
  const description = [
    parameter.description,
    parameter.required ? "Required." : "",
    validation.min === undefined ? "" : `Minimum ${validation.min}.`,
    validation.max === undefined ? "" : `Maximum ${validation.max}.`,
    validation.monotonic === "increasing"
      ? "Can only increase from its current value on an existing workspace."
      : "",
    validation.monotonic === "decreasing"
      ? "Can only decrease from its current value on an existing workspace."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const reset = edited ? (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      disabled={disabled}
      onClick={onReset}
    >
      Use evaluated value for {label}
    </Button>
  ) : null;

  if (type === "list(string)" && options.length > 0) {
    const selected = listValue(value);
    const unavailable = selected.filter(
      (item) => !options.some((option) => option.value === item),
    );
    return (
      <FieldSet disabled={disabled} aria-describedby={descriptionId}>
        <FieldLegend className="wrap-anywhere">{label}</FieldLegend>
        <FieldDescription id={descriptionId}>{description}</FieldDescription>
        {options.map((option, index) => {
          const optionId = `${id}-${index}`;
          return (
            <Field orientation="horizontal" key={optionId}>
              <Checkbox
                id={optionId}
                aria-labelledby={`${optionId}-label`}
                disabled={disabled}
                checked={selected.includes(option.value)}
                onCheckedChange={(checked) =>
                  onEdit(
                    JSON.stringify(
                      checked
                        ? [...selected, option.value]
                        : selected.filter((item) => item !== option.value),
                    ),
                  )
                }
              />
              <div className="min-w-0 wrap-anywhere">
                <FieldLabel id={`${optionId}-label`} htmlFor={optionId}>
                  {option.name || option.value}
                </FieldLabel>
                {option.description ? (
                  <FieldDescription>{option.description}</FieldDescription>
                ) : null}
              </div>
            </Field>
          );
        })}
        {unavailable.length ? (
          <FieldDescription>
            Current selections no longer offered: {unavailable.join(", ")}.
          </FieldDescription>
        ) : null}
        {reset}
      </FieldSet>
    );
  }
  const errorId = `${id}-error`;
  const inputProps = {
    id,
    disabled,
    "aria-describedby": invalid ? `${descriptionId} ${errorId}` : descriptionId,
    "aria-invalid": invalid || undefined,
  };
  const optionRows = options.length
    ? options
    : type === "bool"
      ? [
          { value: "true", name: "Yes" },
          { value: "false", name: "No" },
        ]
      : [];
  const selectedIndex = optionRows.findIndex(
    (option) => option.value === value,
  );
  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor={id} className="wrap-anywhere">
        {label}
      </FieldLabel>
      {optionRows.length && type !== "list(string)" ? (
        <NativeSelect
          {...inputProps}
          className="w-full"
          value={selectedIndex < 0 ? "" : String(selectedIndex)}
          onChange={(event) => {
            const option = optionRows[Number(event.currentTarget.value)];
            if (option) onEdit(option.value);
          }}
        >
          <NativeSelectOption value="" disabled>
            {value === undefined ? "Choose a value" : `Current: ${value}`}
          </NativeSelectOption>
          {optionRows.map((option, index) => (
            <NativeSelectOption key={index} value={index}>
              {option.name || option.value}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      ) : type === "list(string)" ? (
        <Textarea
          {...inputProps}
          value={listValue(value).join("\n")}
          maxLength={4096}
          onChange={(event) =>
            onEdit(
              JSON.stringify(
                event.currentTarget.value === ""
                  ? []
                  : event.currentTarget.value.split("\n"),
              ),
            )
          }
        />
      ) : formType === "textarea" ? (
        <Textarea
          {...inputProps}
          value={value ?? ""}
          maxLength={4096}
          onChange={(event) => onEdit(event.currentTarget.value)}
        />
      ) : (
        <Input
          {...inputProps}
          type={type === "number" ? "number" : "text"}
          step="any"
          min={validation.min}
          max={validation.max}
          value={value ?? ""}
          maxLength={4096}
          onChange={(event) => onEdit(event.currentTarget.value)}
        />
      )}
      <FieldDescription id={descriptionId}>
        {description}
        {type === "list(string)"
          ? " Enter one item per line."
          : type === "string" &&
              formType === "textarea" &&
              !optionRows.length &&
              !invalid
            ? " Use a single line."
            : ""}
      </FieldDescription>
      {invalid ? (
        <FieldError id={errorId}>
          Use a single line without control characters.
        </FieldError>
      ) : null}
      {reset}
    </Field>
  );
}
