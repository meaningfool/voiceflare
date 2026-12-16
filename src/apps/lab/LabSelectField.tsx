import { useId } from "react";

import { Field, FieldLabel } from "@/apps/lab/components/ui/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/apps/lab/components/ui/select";
import { cn } from "@/apps/lab/lib/utils";

type SelectFieldOption = {
  label: string;
  value: string;
  /** An option shown but not selectable. */
  disabled?: boolean;
};

/** Options shown together under their label (`data-lab-setting-group`). */
type SelectFieldGroup = Readonly<{ label: string; options: readonly SelectFieldOption[] }>;

/** A setting's options: in one list, or in labelled groups. */
type SelectFieldChoices =
  | Readonly<{ options: readonly SelectFieldOption[]; groups?: never }>
  | Readonly<{ groups: readonly SelectFieldGroup[]; options?: never }>;

/**
 * A Lab run setting: a select whose trigger carries its name (`data-lab-run-setting`) and whose
 * options carry their values (`data-lab-setting-option`), in one list or in labelled groups.
 */
export function LabSelectField({
  className,
  disabled,
  label,
  name,
  onValueChange,
  onValueReselect,
  options,
  groups,
  placeholder = "Select an option",
  value,
}: SelectFieldChoices & {
  className?: string;
  disabled: boolean;
  label: string;
  name: string;
  onValueChange: (value: string) => void;
  onValueReselect?: (value: string) => void;
  placeholder?: string;
  value: string | null;
}) {
  const fieldId = useId();
  // One list is one group without a label.
  const shown: readonly Readonly<{
    label: string | null;
    options: readonly SelectFieldOption[];
  }>[] = groups ?? [{ label: null, options: options ?? [] }];

  return (
    <Field className={cn("run-setting-field", className)} data-disabled={disabled || undefined}>
      <FieldLabel htmlFor={fieldId}>{label}</FieldLabel>
      <Select disabled={disabled} onValueChange={onValueChange} value={value ?? ""}>
        <SelectTrigger id={fieldId} className="w-full bg-card" data-lab-run-setting={name}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          {shown.map((group) => (
            <SelectGroup key={group.label ?? ""} data-lab-setting-group={group.label ?? undefined}>
              {group.label === null ? null : <SelectLabel>{group.label}</SelectLabel>}
              {group.options.map((option) => (
                <SelectItem
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled === true}
                  data-lab-setting-option={option.value}
                  onPointerUp={() => {
                    if (value === option.value) onValueReselect?.(option.value);
                  }}
                  onKeyDown={(event) => {
                    if (value === option.value && (event.key === "Enter" || event.key === " ")) {
                      onValueReselect?.(option.value);
                    }
                  }}
                >
                  {option.label}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}
