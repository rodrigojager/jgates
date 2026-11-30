using Calc;
using Xunit;

public class AgeTests
{
    [Fact]
    public void AnAdult() => Assert.True(Age.IsAdult(40));

    [Fact]
    public void AdultGroup() => Assert.Equal("adult", Age.Group(40));
}
