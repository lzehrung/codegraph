def price():
    # `price` in the import opens the function around it, and a rename of that function changes the import.
    from prices import price as net_price

    return net_price() * 2


price()
