namespace Demo;

class Main
{
    int Direct(Amount a) => a.Value; // @goto amountValue @ref amountValue @not-ref boxValue
    bool IsSet(Amount? a) => a.HasValue; // @goto not_found=HasValue @not-ref amountHasValue @rename amountHasValue unsafe
    Amount Unwrap(Amount? a) => a.Value; // @goto not_found=Value @not-ref amountValue @not-ref boxValue
    int Read(Box? a) => a is null ? 0 : a.Value; // @goto boxValue @ref boxValue @not-ref amountValue
    int? Conditional(Amount? a) => a?.Count(); // @goto amountCount @ref amountCount @not-ref boxCount
}
