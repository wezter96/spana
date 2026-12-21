import { openClean, tid, waitContains, waitText } from "./_helpers.mjs";

describe("05 Workspace CRUD", () => {
  it("05.1 Workspace creates task card and shows toast", async () => {
    await openClean("/workspace");
    await $(tid("new-card-input")).setValue("Call mortgage advisor");
    await $(tid("add-card-btn")).click();
    await waitText(tid("card-title-c4"), "Call mortgage advisor");
    await waitContains(tid("toast"), "Created: Call mortgage advisor");
  });

  it("05.2 Workspace toggles completion and filters pills", async () => {
    await openClean("/workspace");
    await $(tid("toggle-c1")).click();
    await $(tid("filter-done")).click();
    await $(tid("card-c1")).waitForDisplayed();
    await $(tid("card-c2")).waitForDisplayed({ reverse: true });
    await $(tid("filter-active")).click();
    await $(tid("card-c2")).waitForDisplayed();
    await $(tid("card-c1")).waitForDisplayed({ reverse: true });
  });

  it("05.3 Workspace inline edits card title", async () => {
    await openClean("/workspace");
    await $(tid("edit-c2")).click();
    await $(tid("edit-input-c2")).setValue("Book private viewing on Vasastan");
    await $(tid("save-edit-c2")).click();
    await waitText(tid("card-title-c2"), "Book private viewing on Vasastan");
  });

  it("05.4 Workspace delete confirmation cancels then deletes", async () => {
    await openClean("/workspace");
    await $(tid("delete-c3")).click();
    await $(tid("confirm-delete-dialog")).waitForDisplayed();
    await $(tid("cancel-delete-btn")).click();
    await $(tid("card-c3")).waitForDisplayed();
    await $(tid("delete-c3")).click();
    await $(tid("confirm-delete-btn")).click();
    await $(tid("card-c3")).waitForDisplayed({ reverse: true });
  });

  it("05.5 Workspace scrollable fixed modal checks deep item and saves", async () => {
    await openClean("/workspace");
    await $(tid("open-modal-btn")).click();
    await $(tid("fixed-modal")).waitForDisplayed();
    const cb = await $(tid("modal-deep-check"));
    await cb.scrollIntoView();
    await cb.click();
    await $(tid("modal-save-btn")).click();
    await waitText(tid("modal-saved-badge"), "Checklist saved");
  });
});
