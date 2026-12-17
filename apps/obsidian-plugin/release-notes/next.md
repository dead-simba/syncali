# Next Obsidian plugin release

## Added

- Conflicting copies now says what each copy adds. Every row reads, for example, "The copy is empty. Nothing in it to keep." or "The copy has 3 lines the current file does not." One button removes every copy that adds nothing: empty ones, ones the same as the current file, and ones already wholly inside it. They go to the trash and your current files are not touched.

## Changed

- Far fewer conflict copies. Syncali no longer keeps a copy of a file that adds nothing to the version from your other devices - an empty file, the same text, or an older version whose every line is still there. When two devices changed the same passage of a note, both versions of that passage are now kept in the note, one after the other, where before the whole note was copied. A line is added to Recent problems when that happens, so you know to look. A copy is still made when a device has a file that genuinely differs and Syncali has no earlier version to merge from.
- The screen for reviewing a copy names both files in full and says which is which: the current file your devices are syncing, and the copy that was set aside. It says what each has that the other lacks, which one loses nothing to remove, and the comparison is labelled "Only in the copy" and "Only in the current file". The buttons read "Keep current file, remove the copy" and "Replace current file with the copy".

## Fixed

- A device set not to sync "Other file types" could stop syncing completely, with "Unable to add key to index 'remotePathKey'" every 30 seconds and a new set of conflict copies each time. It happened when the server held two entries for the same file of a type that device skips. Syncali now records the second one without claiming the first one's place, so the device carries on. A notice no longer says a copy was "saved" for a file that device does not sync.
- When a sync pass fails part way, the conflict copies it had just written are removed again, so a pass that keeps failing no longer leaves a new copy behind on every attempt.
