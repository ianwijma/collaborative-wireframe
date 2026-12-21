import type { Element } from "../../src/model/types";
import { ColorRow, FlagToggles, ICONS, LabelField, NumberSteppers, usesLabel, type EditActions } from "./EditControls";
import { ElementPicker } from "./ElementPicker";
import { pickerName } from "./picker";

/** Phone: Elements bottom sheet (m2-elements). Tap adds and closes. */
export function ElementsSheet({
  onAdd,
  onClose,
  parts,
  onAddPart,
}: {
  onAdd: (type: string) => void;
  onClose: () => void;
  parts?: readonly { id: string; name: string }[];
  onAddPart?: (partId: string) => void;
}) {
  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <section className="sheet" role="dialog" aria-label="Elements">
        <div className="grab" aria-hidden="true" />
        <h2>Elements</h2>
        <ElementPicker
          layout="grid"
          hint="Tap to add it to the screen. Tap an element on the canvas to edit it."
          onAdd={onAdd}
          {...(parts ? { parts } : {})}
          {...(onAddPart ? { onAddPart } : {})}
        />
      </section>
    </>
  );
}

/** Phone: edit sheet for the selected element (m2b). Closes when the selection goes away. */
export function EditSheet({ el, actions }: { el: Element; actions: EditActions }) {
  const part = actions.part;
  return (
    <section className="sheet edit" role="dialog" aria-label={part ? `Part: ${part.name}` : pickerName(el.type)}>
      <div className="grab" aria-hidden="true" />
      <h2>{part ? `Part: ${part.name}` : pickerName(el.type)}</h2>
      {part ? (
        <button type="button" className="btn wide" onClick={part.open}>
          Edit part
        </button>
      ) : (
        <>
          {usesLabel(el) && <LabelField key={el.id} el={el} onCommit={actions.setLabel} className="label-input wide" />}
          <FlagToggles el={el} onFlags={actions.setFlags} />
          <NumberSteppers el={el} onFlags={actions.setFlags} onSize={actions.setSize} />
          <ColorRow el={el} onFlags={actions.setFlags} />
        </>
      )}
      <div className={part ? "row2" : "row3"}>
        {!part && (
          <button type="button" className="btn" onClick={actions.duplicate}>
            {ICONS.duplicate}
            Duplicate
          </button>
        )}
        <button type="button" className="btn" onClick={() => actions.layer("up")}>
          {ICONS.up}
          Up
        </button>
        <button type="button" className="btn" onClick={() => actions.layer("down")}>
          {ICONS.down}
          Down
        </button>
      </div>
      <button type="button" className="btn danger wide" onClick={actions.remove}>
        {ICONS.trash}
        Delete
      </button>
    </section>
  );
}
