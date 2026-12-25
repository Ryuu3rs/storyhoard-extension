// The sentence a restore, an import or a pull ends on when single values of the copy could not be read. It starts
// with a space, as it follows the sentence that says what came in, and is empty when every value was read.
export function leftOutText(count: number | undefined): string {
    if (!count) return ""
    return count === 1
        ? " 1 value could not be read and was left out; its title was kept."
        : ` ${count} values could not be read and were left out; their titles were kept.`
}
